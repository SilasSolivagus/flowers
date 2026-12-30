import { sql } from 'drizzle-orm';
import { stat } from 'node:fs/promises';
import { db } from '../../db/client.js';
import { ARTIFACT_PREFIX, artifactFile } from '../uemaster/store.js';
import {
  can, lineLabelOf, type Ability, type Member, type RequirementFacts,
} from '../auth/roles.js';
import { listArtifacts, type ArtifactRef } from '../uemaster/list.js';
import { evaluateLock } from '../requirements/brief.js';
import { findDuplicates } from '../requirements/duplicates.js';
import { evaluateStageLock } from '../uemaster/gate.js';
import { healStaleJobs } from '../uemaster/liveness.js';
import type { AttemptPhase } from '../uemaster/trace.js';
import { STATE_LABEL, type State } from '../state-machine.js';
import { fingerprintOfRow, freshnessOf, type Freshness } from '../requirements/fingerprint.js';
import { configFieldLabel } from '../requirements/fields.js';
import { normalizePlatforms, platformsLabel } from '../requirements/platforms.js';
import { configSheetUrl, type ConfigCheck } from '../requirements/config-check.js';
import { normalizePriority, priorityLabel } from '../requirements/priority.js';
import { typeLabel, typeSuffix } from '../requirements/type.js';
import { sourceLabel } from '../requirements/source.js';
import {
  daysSinceShanghai, formatMonthDay, percentBetween, shanghaiToday,
} from './board.js';

/**
 * 抽屉里的六段：信息 / 承诺 / 参考 / 评审 / 记录 / 动作。
 *
 * 六段一次查完，不是为了快，是为了**页面不再有第二个数据源**：抽屉里任何一格要
 * 再发一次查询，就说明读模型漏了东西，而这六段是线稿评审时定下的全部内容
 * （~/Flower/docs/ux/gate-console/wire.html 的 #s-drawer）。
 */

/**
 * 当前状态下合法的动作。名字与页面动作条、server action 一一对应。
 *
 * `approve` 就是「立项」（2026-11-10 owner 的第二次纠正）。它此前叫 `evaluate`（评估），
 * 因为当时「生成评估材料」与「进待设计」是同一个点击。拆开之后：**材料是产物，
 * 立项是决定**——生成走「参考」段那一行的「生成」（`uemaster/start.ts`），不改状态；
 * 立项是这里这个动作，`inbox → design`，状态机的 trigger 也叫 `approve`。
 *
 * 名字必须改，不能留：一个叫 `evaluate` 的动作会让人以为「点它 = 出材料」，而它做的
 * 恰恰是**与材料无关**的那件事（决定）。「评估」两个字只剩一个合法去处——评估材料
 * 那个产物槽位（`Stage` 的 `evaluate`）。
 */
export type DetailAction =
  | 'approve' | 'submitReview' | 'reject' | 'shelve'
  | 'reviewPass' | 'reviewReject' | 'schedule' | 'bounce' | 'restore'
  /** 回滚（2026-11-10）：live → queue。 */
  | 'rollback'
  /** 退回待开发（2026-11-11）：dev → ready。 */
  | 'reopen'
  /** 移出版本（2026-12-11）：ready / dev / test → queue。 */
  | 'unschedule'
  /** 手动确认上线（2026-12-10）：dev / test → live。 */
  | 'launch'
  /** 免迭代直通（2026-12-10）：inbox / design / queue → ready。 */
  | 'expedite'
  /** 非迭代开始开发（2026-12-10）：ready → dev（仅 adhoc）。 */
  | 'startDev'
  /** 非迭代开始测试（2026-12-30）：dev → test（仅 adhoc）。 */
  | 'startTest';

/**
 * 动作 → 它要求的那一格能力（P4-05）。
 *
 * **不要在这里判断谁能做**：映射只回答「这个按钮属于哪一种写」，结论一律由
 * `can()`（`src/core/auth/roles.ts`）给。界面、服务层、MCP 因此共用同一份规则；
 * 以后往 `DetailAction` 加一个动作时，这张 `Record` 会编译失败，逼人先表态它要
 * 哪一格能力，而不是让它悄悄对所有角色可见。
 *
 * 评审那两个是唯一非 `edit` 的动作：`can('review')` 里有状态门与派单门，
 * 所以「待评审」「不是派给我」两件事都由它回答，这里不重复写。
 */
export const ACTION_ABILITY: Record<DetailAction, Ability> = {
  approve: 'edit',
  submitReview: 'edit',
  reject: 'edit',
  shelve: 'edit',
  schedule: 'edit',
  bounce: 'edit',
  restore: 'edit',
  // 回滚与搁置同一条能力：能决定「这条不做了」的人，也能决定「这条退回去重排」。
  rollback: 'edit',
  reopen: 'edit',
  unschedule: 'edit',
  launch: 'edit',
  // 免迭代直通在 inbox / design 需条线负责人或超管（reassignOwner），在 queue 允许负责人本人（edit）。
  // 静态表给 edit 作为下界，inbox / design 的升档收口在 visibleActions 中执行。
  expedite: 'edit',
  startDev: 'edit',
  startTest: 'edit',
  reviewPass: 'review',
  reviewReject: 'review',
};

/** 抽屉要显不显示某几处控件（描述「编辑」、负责人「改」、参考段的两个写按钮）。 */
export type DetailPermissions = {
  edit: boolean;
  review: boolean;
  reassignOwner: boolean;
  /**
   * 认领（P4-06）：这条需求还没有负责人，而这个人可以把它认领下来。
   * 与 `reassignOwner` 分开：认领只发生在「无主」这一种状态上，而认领之后
   * 这条需求就落到认领人的条线下——它是「立项」，不是「转交」。
   */
  claim: boolean;
  manageMembers: boolean;
};

const NO_PERMISSIONS: DetailPermissions = {
  edit: false, review: false, reassignOwner: false, claim: false, manageMembers: false,
};

/**
 * 参考段里**一个历史版本**的一行（2026-11-10）。
 *
 * 三格各自回答一件事，谁都不能顶替谁：
 * - `url` / `atLabel`：那一版叫什么、哪天生成的（历史行要能点开原文件）；
 * - `filePresent`：那个文件**现在**还在不在（三态，站外链接给 null）；
 * - `contentLost`：那一版的内容是不是**已经被后来的一版覆盖**（存量数据才可能为
 *   true，见迁移 0036）。这一格为 true 时，`url` 指向的文件里装的是别人的内容——
 *   点开能看见东西，但**不是那一版**，界面上必须说清，否则就是拿一份材料冒充另一份。
 */
export type DetailHistoryRef = {
  url: string;
  at: string;
  atLabel: string | null;
  filePresent: boolean | null;
  contentLost: boolean;
};

export type DetailRef = {
  stage: 'evaluate' | 'review' | 'inspect';
  label: string;
  url: string | null;
  at: string | null;
  /** 已格式化成 MM-DD 的那一天（页面不再自己算日期）。 */
  atLabel: string | null;
  /** 库里**有没有这一行**（有行才谈得上「文件在不在」）。 */
  present: boolean;
  /**
   * 磁盘上**还有没有**这份文件：`present` 只说库里有行，这一格说文件在不在。
   *
   * 为什么要多一格（2026-11-08 事故）：`data/uemaster/` 是 git 忽略的运行期目录，
   * 一次在子 agent 会话里跑的 `git clean -fdx` 把它整个删掉，而
   * `uemaster_artifacts` 的行还在——抽屉照样给出链接，点开是 404「产物不存在」。
   * 两个读侧（磁盘 / 库）之间没有任何一处对过账，界面因此把一条死链当成按钮。
   *
   * 三态，不是布尔：
   * - `true`：站内路径，文件在；
   * - `false`：站内路径，文件不在（要么被删，要么从没落过盘）——界面显示「文件已丢失」；
   * - `null`：**站外链接**（`http(s)://…`，人能 attach 外链）。那不是我们的文件，
   *   不该由本地磁盘判它死没死，所以不给结论。
   *
   * 没有产物行（`present: false`）时是 `false`：本来就什么都没有，这一格只在
   * `present` 为真时被界面读。
   */
  filePresent: boolean | null;
  /**
   * 这份产物与**当前**描述是否对得上（P4-02）。
   *
   * 三态而不是一个布尔：`unknown`（产物上没有指纹：P4-02 之前落库的行，或人/agent
   * 直接 attach 的行）与 `stale`（指纹不等）是两件不同的事，界面上也是两句不同的话
   * （「版本未知」/「需求已更新」）。把它算在读模型里、而不是让抽屉自己比一遍，
   * 是因为「当前指纹」要那一行需求的描述，只有这里取得到。
   */
  freshness: Freshness;
  /** 这个阶段存过几版（0 = 还没生成过）。按钮上的「第 N 版」用它。 */
  versions: number;
  /**
   * **更早的那几版**（2026-11-10 owner 的第一次纠正）：最新一份之外的历史，新的在前。
   *
   * 为什么它是读模型的一格而不是界面自己数：历史版本必须**打得开**（owner 的原话），
   * 而「打不开」有两种完全不同的原因——文件不在了（`filePresent: false`），与文件还在
   * 但装的是后来那一版的内容（`contentLost: true`，固定文件名时代的存量数据）。两件事
   * 要分两句说，所以两格分开给；界面只负责画。
   *
   * `[]` = 没有历史（第一次生成，或只有一版）。这一格**不含**最新那一份：最新的事
   * 上面的 `url` / `at` / `freshness` 已经说完，重复出现只会让人以为有两份。
   */
  history: DetailHistoryRef[];
  /**
   * 这个阶段**正在跑**的那次生成（null = 没有）。
   *
   * P2.6 起参考段那一行的按钮是「生成」——服务器自己跑生成器，产物落回
   * `data/uemaster/`，这一行随即变成链接。「生成中」这个状态因此必须从库里读：
   * 页面刷新、换一个人打开同一条需求，看到的都得是同一件事；一个只活在客户端
   * state 里的「生成中」在刷新之后就变成了「生成」，按下去只会撞一句「正在生成中」。
   *
   * 失败不在这里——失败是一次性的提示（行内那句话），刷新之后行就回到「生成」，
   * 让用户可以重试；把上一次的失败永久挂在那一行会让这条需求看起来永远坏着。
   *
   * 2026-11-10 起**多了三格**（`startedAt` / `phase` / `attempt`）：抽屉里「正在跑」
   * 那一行要显示「在第几步、跑了多久、第几次尝试」，而这三件事在服务端渲染时就已经
   * 知道了。只靠客户端轮询拿它们的话，刷新页面后的第一帧仍然只有一个「生成中」——
   * 而「刷新一下就看不见进度了」正是这次要修的那个观感。
   */
  generation: {
    id: string;
    /** 作业开始的时刻（ISO）：秒表由客户端按它算，逐秒跳。 */
    startedAt: string;
    /** 最新一次尝试属于哪一段（null = 还没问过模型）。中文由 `phases.ts` 给。 */
    phase: AttemptPhase | null;
    /** 走到第几次尝试（0 = 一次都没有；界面只在 > 1 时显示）。 */
    attempt: number;
  } | null;
  /**
   * 这一行现在**不能**生成的理由；`null` = 可以生成。**两道门共用这一格**
   * （2026-11-10）：v1 的阶段门（不在「收集」就不生成评估材料）与六问门（三问没填完）。
   *
   * 只有「评估材料」这一行可能非空：评审的输入是 PRD 本身，走查的输入是 PRD + 代码
   * 镜像，两条都不以六问为前提，也没有 v1 的阶段限制（它们由 `FEATURE_REVIEW_MATERIALS`
   * 关着，那是入口开关，不是这一格的事）。
   *
   * 为什么两道门只给一格、而不是各加一个字段：界面要做的事只有一件——**把按钮禁用并
   * 写出理由**。两个字段会让界面按「哪一个非空」分叉，读者也会看到两种形状的理由；
   * 而服务层同样只会抛一句话（一句话只能说一个问题）。判据都在 `uemaster/gate.ts` 一处，
   * 谁先生效也在那里定（阶段门在前）。
   *
   * 为什么这一句话要从服务端来、而不是让抽屉自己数空格：它同时是 `startGeneration`
   * 抛出的错误原文。客户端自己拼一句，迟早会变成「按钮还能点、点了才被拒」。所以读模型
   * 把**同一句话**发下来，界面只负责画。
   */
  needsDescription: string | null;
};

/**
 * 一个 stage 上正在跑的那次作业（2026-11-10）。
 *
 * 四个格子全是抽屉那一行要的：`id` 用来继续轮询，`startedAt` 用来跳秒，
 * `phase` / `attempt` 用来告诉读者「在第几步、第几次」。多读一格 `stage` 的活由
 * 调用方按 `stage` 建 Map 收掉。
 */
type RunningJob = {
  id: string;
  startedAt: string;
  phase: AttemptPhase | null;
  attempt: number;
};

export type DetailReview = {
  reviewer: string;
  role: string;
  /** 用户看得懂的那条线：功能线 / 商业线。 */
  line: string;
  verdict: string;
  verdictLabel: string;
  reason: string | null;
  decidedAt: string | null;
  decidedAtLabel: string | null;
};

export type DetailEvent = {
  seq: number;
  type: string;
  /** 中文动作名（'评审通过'），不是事件类型串。 */
  label: string;
  /** 事件里的细节（原因、日期、PRD 链接），没有就 null。 */
  note: string | null;
  actor: string;
  at: string;
  /** 时间轴左边那一列的 MM-DD。 */
  dateLabel: string;
};

export type Detail = {
  id: string;
  number: number;
  title: string;
  state: State;
  stateLabel: string;
  days: number;
  info: {
    /**
     * 类型（Ruling 1）：`commercial` / `feature` / **null**。
     *
     * null 是合法值（「还没说要算商业还是功能」）。界面两处用法不同：
     * - 抽屉抬头（`PAN-7 · 功能类`）用 `typeSuffix()`，null → 整段不渲染；
     * - 信息表的「类型」一行用 `typeLabel`，null → 「未指定」。
     * 两处的差别是有意的：抬头是标题行（省掉一段没人读的话），信息表是字段
     * （必须有一格说得清它是空的）。
     */
    type: string | null;
    typeLabel: string;
    /** 抬头那一行的后缀（`功能类`）；null 时不渲染。见上面。 */
    typeSuffix: string | null;
    requester: string;
    owner: string | null;
    /**
     * 负责人所在条线（P4-06）：权限的锚点。抽屉把它显示在负责人后面，因为
     * 「谁能改这条需求」从这一行就能读出来——不写出来，读者会以为锚点仍是类型。
     * null = 没有负责人，或负责人没有条线（超管）。
     */
    ownerLine: string | null;
    ownerLineLabel: string | null;
    prdUrl: string | null;
    /** 备注（2026-11-10）：null = 没写。 */
    remark: string | null;
    /** 迁移来源：老 Flower 那条需求的 uuid（2026-11-11 起给 MCP 对账用）。 */
    legacyRef: string | null;
    /**
     * 平台（P4-08）：这条需求落在哪几个端上。空数组 = 未标注。
     *
     * 放在 `info` 而不是 `description`：它是「这条需求是什么」的分类属性（跟类型、
     * 提出人同一层），不是六个结构化问题之一。抽屉把它渲染成信息段里的一行；
     * **看板卡上没有它**——那张卡只有两行，一个九列的板放不下第三个标签。
     */
    platforms: string[];
    /** 上面那组键的一行中文（`H5 · 移动端`），空数组时是「未标注」。 */
    platformsLabel: string;
    /**
     * 优先级（P4-09）：`p0|p1|p2|p3|green`，null = 未定。
     *
     * 放在 `info` 的理由与平台相同：它是「这条需求是什么」的分类属性，
     * 不是六个结构化问题之一。看板卡上也没有它（两行放不下第三个标签）。
     */
    priority: string | null;
    /** 上面那个键的中文（`P0` / `绿色通道`），null 时是「未定」。 */
    priorityLabel: string;
    configCheck: ConfigCheck | null;
    configCheckLabel: string;
    configSheetUrl: string;
    /**
     * 来源（Ruling 3）：六类之一，null = 未标注。
     *
     * 放在 `info` 的理由与平台 / 优先级相同：它是「这条需求是谁提的」，
     * 与提出人是同一层。看板卡上没有它（两行放不下第三个标签）。
     */
    source: string | null;
    /** 上面那个键的中文；null 时是「未标注」。 */
    sourceLabel: string;
    /** 「其他」的自述（只有 `source === '其他'` 时才可能有值）。 */
    sourceNote: string | null;
    skipReason: string | null;
    stateLabel: string;
    stateEnteredAt: string;
    createdAt: string;
    days: number;
  };
  commit: {
    release: { id: string; name: string; windowStart: string; releaseDate: string } | null;
    testAt: string | null;
    testAtLabel: string | null;
    dueAt: string | null;
    dueAtLabel: string | null;
    /** 「时间已用 %」：今天在 [版本开工日, 承诺完成日] 区间里的位置（spec §4）。 */
    timeUsed: { percent: number; from: string; to: string } | null;
  };
  /**
   * 六个描述性问题（P4-02）：抽屉只读展示 + 编辑表单的初始值。
   *
   * 与 `info` 分开，因为它们的读者不同：`info` 是「这条需求是谁提的、停在哪」，
   * 六问是「它要做什么」。混在一起会让抽屉的「信息」段变成一张什么都有的表，
   * 而编辑表单只需要这六个字段（标题在 `title` 上，PRD 链接在 `info` 里）。
   */
  description: {
    context: string | null;
    problem: string | null;
    outcome: string | null;
    surfaces: string | null;
    edgeCases: string | null;
    outOfScope: string | null;
  };
  refs: DetailRef[];
  review: DetailReview | null;
  events: DetailEvent[];
  /**
   * 动作条：**状态合法 ∩ 这个人能做**（P4-05）。
   *
   * 服务层拒绝的是「做不成」，这里过滤的是「看不看得见」。两件事必须同时成立：
   * 只过滤服务层会让 owner 那句「别人连按钮都不出现」不成立；只过滤界面会让
   * 一个手写的请求仍然成功（那才是安全洞）。所以交集在这里算，规则从 `can()` 来。
   *
   * 没有身份（`actor === undefined`）时退回「这个状态合法的全部」：那是这个字段在
   * P4-05 之前就有的口径，现在只剩漂移探测器在用（它要的是 `actionsFor` 本身）。
   * 明确「没有身份」（`null`）则是空数组——没有身份的人不该看见任何动作，
   * MCP 里查不到成员行（停用 / 已删）时就落这一格。
   */
  actions: DetailAction[];
  /** 上面那几处控件各自要不要渲染。同样只来自 `can()`，页面不自己推导。 */
  permissions: DetailPermissions;
  /**
   * 疑似重复（2026-11-11）：池子里与这条标题像的需求（最多 3 条，不含自己）。
   *
   * 之前只有 MCP/API 的创建响应里带这个，网页上看不到——所以「新建时提示重复」对
   * 在网页上点按钮的人等于没有。现在抽屉里直接显示：「疑似重复：PAN-380（收集）」。
   */
  duplicates: Array<{ id: string; number: number; title: string; state: string }>;
};

const ROLE_LINE: Record<string, string> = {
  pm: 'PM',
  commercial_reviewer: '商业线',
  feature_reviewer: '功能线',
};

const VERDICT_LABEL: Record<string, string> = {
  handed: '待签',
  passed: '通过',
  rejected: '打回',
  voided: '作废',
};

/** `uemaster.attached` 在时间轴上的中文名：按 payload 里的 stage 分词。 */
const ATTACH_LABEL: Record<string, string> = {
  evaluate: '提交评估材料',
  review: '提交评审材料',
  inspect: '提交走查材料',
};

/**
 * 状态 → 当前合法的动作。
 *
 * 与 `src/core/requirements/terminal.ts` 的口径对齐：**任何非终态都能搁置**
 * （那条规则由 isShelvable 承载，不在 TRANSITIONS 里——表只登记单步迁移），
 * 已搁置只能恢复，已拒绝到顶。
 *
 * 写成穷举 switch 而不是查表：给 State 加成员时这里编译失败，逼人重新表态；
 * 页面拿到的动作列表因此不可能悄悄漏掉一个状态。
 */
export function actionsFor(state: State): DetailAction[] {
  switch (state) {
    case 'inbox':
      // 「立项」= inbox → 待设计，触发是 `approve`（状态机里那条边就叫这个名字）。
      //
      // 它一度被拿掉，理由是「评估材料要生成，一个点一下就能完成的按钮是假的」。
      // 那个理由现在反而更成立了——**因为生成本身不再是一个「顺带改状态」的动作**
      // （2026-11-10 的第二次纠正）：材料出几版都可以，状态只有点了这个按钮才动。
      // 认领只给了负责人、不动状态，收集状态的唯一出口就是立项——不把它放回来，
      // 认领完就卡死在收集列，只能直接提交 PRD 跳过设计。
      //
      // 谁能点由 `can('edit')` 过滤：无主时谁都不行（先认领），有主时只有负责人 /
      // 条线负责人 / 超管。生成按钮与它同一条能力（`detail.permissions.edit`），
      // 两个动作的权限口径因此不会分叉。
      return ['approve', 'submitReview', 'expedite', 'reject', 'shelve'];
    case 'design':
      return ['submitReview', 'expedite', 'shelve'];
    case 'review':
      return ['reviewPass', 'reviewReject', 'shelve'];
    case 'queue':
      return ['schedule', 'expedite', 'shelve'];
    case 'ready':
      return ['startDev', 'unschedule', 'shelve'];
    case 'dev':
      // 非迭代开始测试（2026-12-30）：仅 adhoc 可见；标准迭代按提测日由时钟推进。
      // 退回待开发（2026-11-11）：接错了 / 方案变了，退回去重新排期。
      // 确认上线（2026-12-10）：提前发版或不跟迭代时由负责人手动收口。
      return ['startTest', 'launch', 'reopen', 'unschedule', 'shelve'];
    case 'test':
      return ['launch', 'bounce', 'unschedule', 'shelve'];
    case 'live':
      // 走查在 P4 范围外（plan「不在 P4 范围」），所以这里没有走查；
      // 参考段的「走查材料」留着槽位，等 P2 的 uemaster_artifacts 接上。
      //
      // 回滚（2026-11-10）：发出去的东西有问题时把它退回待排期重排。
      // 它在 `shelve` 之前——「撤回重排」比「这件事不做了」常用得多。
      return ['rollback', 'shelve'];
    case 'rejected':
      return [];
    case 'shelved':
      return ['restore'];
  }
}

/**
 * 动作条的真值：`actionsFor(state)` ∩ `can(actor, facts, ability)`。
 *
 * 这是这一层唯一的过滤点——页面拿到的就是结果，它不再做一次 `can()`（那样会出现
 * 第二份判断，而两份判断一定会分叉）。测试表直接调它，不复制它的实现。
 */
export function visibleActions(
  state: State,
  actor: Member,
  facts: RequirementFacts,
  deliveryMode: 'release' | 'adhoc' = 'release',
): DetailAction[] {
  return actionsFor(state).filter((action) => {
    if ((action === 'startDev' || action === 'startTest') && deliveryMode !== 'adhoc') return false;
    if (action === 'expedite' && (state === 'inbox' || state === 'design')) {
      return can(actor, facts, 'reassignOwner');
    }
    return can(actor, facts, ACTION_ABILITY[action]);
  });
}

/** 抽屉里那几处控件的能力结论。`can()` 是唯一来源，页面只读结果。 */
export function permissionsFor(actor: Member, facts: RequirementFacts): DetailPermissions {
  return {
    edit: can(actor, facts, 'edit'),
    review: can(actor, facts, 'review'),
    reassignOwner: can(actor, facts, 'reassignOwner'),
    claim: can(actor, facts, 'claim'),
    manageMembers: can(actor, facts, 'manageMembers'),
  };
}

type Payload = Record<string, unknown>;

function text(payload: Payload, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * 事件类型 → 抽屉里那一行中文。
 *
 * 事件类型是库里的字符串（`requirement.auto_test` 这种也算），直接显示会把
 * 表名漏到界面上。这里的映射同时是「这十三种事件都有中文」的一份清单：
 * 新增事件类型时它会退回显示原始 type，一眼睛就能看出漏了谁。
 */
function describe(type: string, payload: Payload): { label: string; note: string | null } {
  switch (type) {
    case 'requirement.config_check_updated':
      return { label: '业务配置', note: configFieldLabel(text(payload, 'to')) };
    case 'requirement.config_screenshot_uploaded':
      return { label: '自检截图', note: text(payload, 'fileName') };
    case 'requirement.created':
      return { label: '提出需求', note: text(payload, 'title') };
    case 'requirement.evaluated':
      // 事件类型是库里的历史字符串（改它会让同一条时间线出现两个名字），但它记的事实
      // 只有一件：这一行进入了待设计。2026-11-10 起那件事只能由「立项」触发——材料
      // 落地不再改状态（见 `uemaster/attach.ts`）。所以标签就写动作名，不写「评估完成」：
      // 评估材料出没出、出了几版，与这一行无关。
      return { label: '立项，进入待设计', note: null };
    case 'requirement.review_requested': {
      const skipped = payload.skippedEvaluation === true;
      return {
        label: skipped ? '跳过评估，直接提交评审' : '提交评审',
        note: text(payload, 'prdUrl'),
      };
    }
    case 'requirement.review_passed':
      return { label: '评审通过', note: null };
    case 'requirement.review_rejected':
      return { label: '评审打回', note: text(payload, 'reason') };
    case 'requirement.scheduled': {
      const test = text(payload, 'commitTestAt');
      const due = text(payload, 'commitDueAt');
      return {
        label: '排进版本',
        note: test && due ? `提测 ${test} · 承诺 ${due}` : null,
      };
    }
    case 'requirement.auto_dev':
      return { label: '到开工日，自动进入开发中', note: null };
    case 'requirement.auto_test':
      return { label: '到提测日，自动进入测试中', note: null };
    case 'requirement.auto_live':
      return { label: '到承诺完成日，自动上线', note: null };
    case 'requirement.launched':
      return { label: '确认上线', note: text(payload, 'reason') };
    case 'requirement.expedited': {
      const reason = text(payload, 'reason');
      const due = text(payload, 'commitDueAt');
      return {
        label: '免迭代直通，进入待开发',
        note: [reason, due ? `预计 ${due}` : null].filter(Boolean).join(' · ') || null,
      };
    }
    case 'requirement.started_dev':
      return { label: '开始开发', note: null };
    case 'requirement.started_test':
      return { label: '开始测试', note: null };
    case 'requirement.bounced': {
      const due = text(payload, 'newCommitDueAt');
      const reason = text(payload, 'reason');
      return {
        label: '打回开发中',
        note: [reason, due ? `新承诺 ${due}` : null].filter(Boolean).join(' · ') || null,
      };
    }
    case 'requirement.updated': {
      // 事件里记的是「改了哪几问」（`fields: [{field,label,from,to}]`，见 manage.ts）。
      // 时间轴上只写字段名：一整段新描述不该在这里出现第二遍（正文在 ① 描述段）。
      const fields = Array.isArray(payload.fields) ? payload.fields : [];
      const labels = fields
        .map((item) => (typeof item === 'object' && item !== null
          ? (item as Payload).label
          : null))
        .filter((label): label is string => typeof label === 'string' && label !== '');
      return { label: '更新描述', note: labels.length > 0 ? labels.join(' · ') : null };
    }
    case 'requirement.deleted':
      return { label: '删除需求', note: text(payload, 'title') };
    case 'requirement.owner_assigned': {
      // 认领（from 为 null，P4-06）与转交共用一条事件：读侧要回答的是同一件事——
      // 「负责人是谁、什么时候换的」。时间轴上分开写，因为「他认领的」与「别人交给他的」
      // 是两句不同的话，混成一句会让认领看起来像一次人事安排。
      const from = text(payload, 'from');
      const to = text(payload, 'to') ?? '';
      return from === null
        ? { label: '认领，成为负责人', note: to }
        : { label: '转交负责人', note: `${from} → ${to}` };
    }
    case 'requirement.rejected':
      return { label: '拒绝', note: text(payload, 'reason') };
    case 'requirement.shelved':
      return { label: '搁置', note: text(payload, 'reason') };
    case 'requirement.restored':
      return { label: '恢复，回到收集', note: null };
    case 'requirement.state_changed': {
      // 系统改写过状态（2026-11-10 起：存量回退，见 `scripts/migrate-brief-to-inbox.ts`）。
      // 两端都用 `STATE_LABEL` 的中文：`design` / `inbox` 这种键不该出现在时间轴上。
      // `reason` 是这一行的全部意义——一年后翻事件流时，只有它能回答「为什么把它退回来」。
      const from = STATE_LABEL[text(payload, 'from') as State] ?? text(payload, 'from');
      const to = STATE_LABEL[text(payload, 'to') as State] ?? text(payload, 'to');
      return {
        label: from !== null && to !== null ? `状态变更：${from} → ${to}` : '状态变更',
        note: text(payload, 'reason'),
      };
    }
    case 'requirement.migrated': {
      // 从 Flower 搬进来的行（P4-09）。时间轴上要说清「这是迁入的」，并给出原编号——
      // 想回旧系统对账时，PAN 编号对不上，原编号是唯一的锚。
      const number = payload.sourceNumber;
      return {
        label: '从 Flower 迁入',
        note: typeof number === 'number' ? `Flower #${number}` : null,
      };
    }
    case 'uemaster.attached': {
      // 时间轴上不能出现 `uemaster.attached` 这种库里的串（见上面这条函数的用意）。
      // 三种 stage 各有各的中文名；认不出的 stage 退回「提交材料」，仍然不显示原始类型。
      const label = ATTACH_LABEL[text(payload, 'stage') ?? ''] ?? '提交材料';
      return { label, note: text(payload, 'url') };
    }
    default:
      return { label: type, note: null };
  }
}

/** payload 列是 text，存的是 JSON 串；解析失败不该让抽屉整页挂掉。 */
function parsePayload(raw: string): Payload {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Payload)
      : {};
  } catch {
    return {};
  }
}

/**
 * 「时间已用 %」。
 *
 * 区间左端取版本开工日（`window_start`）；没有版本（没排期）时整段不显示——spec §4
 * 明确「没排期则不显示」。右端是承诺完成日。用毫秒算再夹到 0..100：还没开工是 0%，
 * 过点是 100%，不算出 -40% 或 137% 这种读者要自己解读的数字。
 */
function timeUsed(
  windowStart: string | null, dueAt: string | null,
): { percent: number; from: string; to: string } | null {
  const percent = percentBetween(windowStart, dueAt);
  if (percent === null || !windowStart || !dueAt) return null;
  return { percent, from: windowStart, to: dueAt };
}

/**
 * 一个站内产物路径 → 文件在不在磁盘上。
 *
 * 为什么在这里 stat 而不是在写侧记一列：文件是被**别的东西**删掉的（一次
 * `git clean -fdx`、一次手工 `rm`、一次换机器但没搬 `data/`），写侧根本没有机会
 * 知道。读一次 stat 是唯一能回答「现在还在不在」的办法，而一行一 stat 的代价是
 * 可以接受的：一条需求最多三处材料。
 *
 * 站外链接直接给 `null`（不是我们的文件，不判）；`artifactFile` 的越界/形状错误
 * 折成 `false`：那种名字本来就不会有文件。
 */
async function filePresentOf(url: string): Promise<boolean | null> {
  if (!url.startsWith(ARTIFACT_PREFIX)) return null;
  try {
    const info = await stat(artifactFile(url));
    return info.isFile();
  } catch {
    return false;
  }
}

/**
 * 参考段里「一处 UEmaster 材料」那一行：有产物就是链接 + 那天的日期，没有就是
 * 「还没生成」（`present: false`）。
 *
 * 没有产物时这一行**仍然渲染**（P2 Task 4 起）：它不是空槽位，而是这一阶段的
 * 入口——行上写着阶段名，右侧一个「生成」按钮（P2.6：由服务端跑生成器），
 * 另外还留着「交回材料」这条人走的路。所以 `present` 只决定**渲染链接还是「还没
 * 生成」**，不决定渲染还是不渲染。
 *
 * 2026-11-08 起多了 `filePresent`：库里有行 ≠ 磁盘上有文件。这一格是异步来的
 * （`filePresentOf` 要 stat），所以这函数也是异步的——三行并发，不是串行三次。
 *
 * `generation` 是「这个阶段正在跑的那次作业」，由调用方传入。三行同一种形状，
 * 包括 review（P2 之前它在没有产物时显示「PRD 快照」）：PRD 链接不靠这一行承载——
 * 信息段的「PRD 链接」一直在，抽屉里点得到。
 *
 * 2026-11-10 起第三个参数是**这一阶段的全部版本**（新的在前，来自 `listArtifacts`），
 * 不再是「最新那一行」：抽屉现在画「最新一份 + 历史（N 版）」，而历史行要能点开。
 * 最新 = `versions[0]`；其余照原顺序进 `history`。三个 stage 的 `stat` 并发跑
 * （`Promise.all`），不是一个版本一个来回。
 */
async function artifactRef(
  stage: DetailRef['stage'],
  label: string,
  versions: ArtifactRef[],
  running: RunningJob | null,
  currentHash: string,
  /**
   * 这一行的「不能生成」理由（2026-11-10：v1 阶段门 + 六问门，同一个形状）。
   * **由调用方按 stage 决定给不给**：只有评估材料有这两道门，评审 / 走查两行永远是
   * null（它们的输入不是六问，也没有评估那条阶段限制）。
   * 由调用方算一次再传下来，而不是这里再算一遍：三行共用的判断不该有三份。
   */
  needsDescription: string | null,
): Promise<DetailRef> {
  const generation = running === null ? null : {
    id: running.id,
    startedAt: running.startedAt,
    phase: running.phase,
    attempt: running.attempt,
  };
  const latest = versions[0];
  if (!latest) {
    // 没有产物：新鲜度这一格没有意义（界面上那一行是「生成」入口，不是链接）。
    // 给 'unknown' 而不是留空：类型只有三态，而这一格只在 `present` 时被读。
    // `filePresent: false`：库里没有行，也就不可能有「这一行的文件」。
    return {
      stage, label, url: null, at: null, atLabel: null, present: false,
      filePresent: false, freshness: 'unknown', versions: 0, history: [],
      generation, needsDescription,
    };
  }
  const at = latest.at.toISOString();
  // 历史行的 `stat` 与最新那一份并发：一行一 stat 是可接受的（一条需求最多三处材料、
  // 每处最多几十版），串行写却会让抽屉为一屏历史多等几十个来回。
  const history = await Promise.all(versions.slice(1).map(async (older): Promise<DetailHistoryRef> => {
    const olderAt = older.at.toISOString();
    return {
      url: older.url,
      at: olderAt,
      atLabel: formatMonthDay(olderAt),
      filePresent: await filePresentOf(older.url),
      // 覆盖这件事是**历史里的一件事实**，不接受「文件还在」的修正：被覆盖的行指向的
      // 文件里装的是后来那一版的内容，`filePresent` 为 true 不代表那一版还在。
      contentLost: older.contentLost,
    };
  }));
  return {
    stage, label, url: latest.url, at, atLabel: formatMonthDay(at), present: true,
    filePresent: await filePresentOf(latest.url),
    freshness: freshnessOf(latest.inputHash, currentHash),
    versions: latest.versions,
    history,
    generation, needsDescription,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Row = {
  id: string;
  number: number;
  title: string;
  /** `text` 可空（Ruling 1）：commercial / feature / null（未指定）。 */
  type: string | null;
  state: State;
  requester: string;
  prd_url: string | null;
  /** 备注（2026-11-10）：只给抽屉与汇总表看，不进生成链路。 */
  remark: string | null;
  /** 迁移来源（Flower 的 uuid）。旧编号在迁移后重排，只有它能对上老系统。 */
  legacy_ref: string | null;
  skip_reason: string | null;
  state_entered_at: string;
  commit_test_at: string | null;
  commit_due_at: string | null;
  delivery_mode: 'release' | 'adhoc';
  created_at: string;
  owner: string | null;
  owner_member_id: string | null;
  owner_line: string | null;
  release_id: string | null;
  release_name: string | null;
  window_start: string | null;
  release_date: string | null;
  context: string | null;
  problem: string | null;
  outcome: string | null;
  surfaces: string | null;
  edge_cases: string | null;
  out_of_scope: string | null;
  /** `text[]`（P4-08）：pg 驱动给的是字符串数组；空数组 = 未标注。 */
  platforms: string[] | null;
  /** `text` 可空（P4-09）：`p0|p1|p2|p3|green`；null = 未定。 */
  priority: string | null;
  config_check: ConfigCheck | null;
  /** `text` 可空（Ruling 3）：六类来源之一；null = 未标注。 */
  source: string | null;
  /** 「其他」那句自述；null = 没写。 */
  source_note: string | null;
};

type ReviewRow = {
  name: string;
  role: string;
  reviewer_id: string;
  verdict: string | null;
  reason: string | null;
  decided_at: string | null;
};

/**
 * 一条需求的抽屉数据；没有这条需求返回 null。
 *
 * 非 uuid 也返回 null 而不是抛 AppError：那个字符串只可能来自手改的 URL 或点坏的链接，
 * 让页面显示「找不到」比把 PG 的 22P02 抛到上层诚实得多（服务层的入口校验仍然按
 * AppError 走，那是写路径的口径，读路径不需要一个错误码）。
 *
 * `actor` 是 P4-05 加的那一半：给了人，`actions` 就是「状态合法 ∩ 他能做」，
 * `permissions` 也按同一次 `can()` 算。页面**必须**给（Shell 已经保证有会话）。
 *
 * P2 起 **MCP 的 requirement_show 也给**（身份来自 token 的那个成员）：不给的后果是
 * agent 被告知了一堆「它的主人做不到」的动作，然后靠一次写工具的失败去猜。今天唯一
 * 还走「不给身份」这条路的只有 `tests/mcp-legal-from.test.ts`——它的对象是
 * `actionsFor(state)` 本身（状态机 → MCP 声明的那张镜像表），与「谁在看」无关。
 */
export async function getRequirementDetail(
  id: string, actor?: Member | null,
): Promise<Detail | null> {
  if (!UUID.test(id)) return null;

  // 三处过滤都带 `deleted_at is null`：软删除的行对外等于不存在（P4-02）。
  // 版本的 join 也带：版本被删之后，那条需求的排期字段仍在，但**版本名不该再显示**
  // （`rel.id` 会因为 join 不成立变成 null，`commit.release` 随之整段消失）。
  const found = await db.execute<Row>(sql`
    select r.id, r.number, r.title, r.type, r.state, r.delivery_mode, r.requester, r.prd_url, r.remark,
           r.legacy_ref, r.skip_reason,
           r.state_entered_at, r.commit_test_at, r.commit_due_at, r.created_at,
           r.context, r.problem, r.outcome, r.surfaces, r.edge_cases, r.out_of_scope,
           r.platforms, r.priority, r.config_check, r.source, r.source_note,
           r.owner_member_id, m.name as owner, m.line as owner_line,
           rel.id as release_id, rel.name as release_name,
           rel.window_start, rel.release_date
      from requirements r
      left join members m on m.id = r.owner_member_id
      left join releases rel on rel.id = r.release_id and rel.deleted_at is null
     where r.id = ${id} and r.deleted_at is null`);
  const row = found.rows[0];
  if (!row) return null;

  // 评审：优先「还挂着的派单」（handed 就是这条需求现在归谁），否则取最近一次判决。
  // 一条需求可能有多行（打回后重新提交会再派一次单），抽屉只显示最近的那一行。
  const reviewRes = await db.execute<ReviewRow>(sql`
    select m.name, m.role, m.id as reviewer_id, ra.verdict, ra.reason, ra.decided_at
      from review_assignments ra
      join members m on m.id = ra.reviewer_member_id
     where ra.requirement_id = ${id}
     order by (ra.verdict = 'handed') desc, ra.decided_at desc nulls last, ra.id desc
     limit 1`);
  const reviewRow = reviewRes.rows[0] ?? null;

  /**
   * 权限事实：全部来自**这一行**（不是调用方口述）。派单只认 `handed` 那一行——
   * 一份已收口的旧派单（passed / rejected）不该继续回答「现在谁签字」。
   */
  const facts: RequirementFacts = {
    ownerMemberId: row.owner_member_id,
    ownerLine: row.owner_line,
    state: row.state,
    reviewerMemberId: reviewRow !== null && reviewRow.verdict === 'handed'
      ? reviewRow.reviewer_id
      : null,
  };
  const permissions = actor === undefined || actor === null
    ? NO_PERMISSIONS
    : permissionsFor(actor, facts);
  const actions = actor === undefined
    ? actionsFor(row.state)
    : (actor === null ? [] : visibleActions(row.state, actor, facts, row.delivery_mode));

  const eventRes = await db.execute<{
    seq: number; actor: string; type: string; payload: string; at: string;
  }>(sql`
    select seq, actor, type, payload, at
      from events
     where requirement_id = ${id}
     order by seq`);

  const today = shanghaiToday();
  const days = daysSinceShanghai(row.state_entered_at, today);

  const review: DetailReview | null = reviewRow
    ? {
      reviewer: reviewRow.name,
      role: reviewRow.role,
      line: ROLE_LINE[reviewRow.role] ?? reviewRow.role,
      verdict: reviewRow.verdict ?? 'handed',
      verdictLabel: VERDICT_LABEL[reviewRow.verdict ?? 'handed'] ?? '待签',
      reason: reviewRow.reason,
      decidedAt: reviewRow.decided_at,
      decidedAtLabel: formatMonthDay(reviewRow.decided_at),
    }
    : null;

  /**
   * 参考段的产物：**每一版都取**，按 stage 分组（组内新的在前）。
   *
   * 2026-11-10 之前这里 `new Map(...map(a => [a.stage, a]))`，把同一 stage 的多行
   * 覆盖成最后一行——那正是「抽屉里只看得到一版」的实现。现在抽屉画「最新一份 +
   * 历史（N 版）」，历史行要能点开，所以每一行都得传下去。
   *
   * 走 `listArtifacts` 而不是在这里再写一遍 SQL：两个读侧各写一份，
   * 迟早在「同毫秒写入怎么定序」这种细节上分叉。
   */
  const byStage = new Map<DetailRef['stage'], ArtifactRef[]>();
  for (const artifact of await listArtifacts(db, id)) {
    const bucket = byStage.get(artifact.stage);
    if (bucket === undefined) byStage.set(artifact.stage, [artifact]);
    else bucket.push(artifact);
  }

  /**
   * 当前描述的指纹：产物那三行把它与各自存下来的 `input_hash` 比一次，得出
   * 「新的 / 需求已更新 / 版本未知」。用的是写侧同一个函数（`fingerprintOfRow`），
   * 所以「编辑保存后产物自己变旧」不需要任何额外写入——它是算出来的，不是存下来的。
   */
  const currentHash = fingerprintOfRow(row);

  /**
   * 正在跑的生成作业，按 stage 取最新一条。
   *
   * 只查 running：done / failed 是历史，抽屉那一行不需要它们的「当前状态」——
   * 成功会变成产物链接（`listArtifacts` 已经给了），失败是行内一次性的提示。
   * `distinct on (stage)` 与 `listArtifacts` 同一个口径：一个 stage 只认最近一次。
   */
  /**
   * 先收孤儿（2026-11-10），与 `jobStatus` / `listRunningJobs` 同一句、同一份判据。
   *
   * 为什么服务端渲染也要收：抽屉的第一帧就是服务端画的。不收的话，一个 pid 已经不在的
   * 作业会让首帧画出一行「正在读 PRD · 00:00」+ 一个秒表，而它永远不会动——用户要先盯
   * 两秒（第一次轮询）才看到真相。收掉之后首帧直接是「生成 / 重新生成」，没有那一帧假象。
   */
  await healStaleJobs(db, { requirementId: id });
  const runningJobs = await db.execute<{
    id: string; stage: string; created_at: string; phase: string | null; attempt: number;
  }>(sql`
    select distinct on (j.stage) j.id, j.stage, j.created_at,
           -- 2026-11-10：抽屉里那一行要显示「在第几步」，所以同一条查询把它带回来
           -- （进度卡 progress.ts 早就在读同两格；两处口径一致，不各写一套）。
           (select t.phase
              from uemaster_job_attempts t
             where t.job_id = j.id
             order by t.created_at desc, t.attempt desc, t.id desc
             limit 1) as phase,
           (select coalesce(max(t.attempt), 0)
              from uemaster_job_attempts t
             where t.job_id = j.id) as attempt
      from uemaster_jobs j
     where j.requirement_id = ${id} and j.status = 'running'
     order by j.stage, j.created_at desc, j.id desc`);
  const running = new Map<string, RunningJob>(runningJobs.rows.map((job) => [job.stage, {
    id: job.id,
    startedAt: new Date(job.created_at).toISOString(),
    phase: (job.phase ?? null) as AttemptPhase | null,
    attempt: Number(job.attempt),
  }]));

  /**
   * 评估那一行为什么不能生成（2026-11-10，两道门共用一格）。
   *
   * 顺序就是优先级，与 `startGeneration` 里那两段的顺序**必须一致**：
   * 1. v1 阶段门：不在「收集」就不生成（一条已经过了评估的需求，材料该是过门之前
   *    就有的东西，见 `gate.ts` 里 `evaluateStageLock` 的理由）；
   * 2. 六问门：核心三问没填完（判据在 `requirements/brief.ts`，与状态机
   *    `guard: 'brief'` 抛出的错误、以及生成前的拒绝是**同一个字符串**）。
   *
   * 一句话只说一个问题：阶段不对时，先补六问没有用（补完还是不能生成），所以阶段门
   * 在前。用 `??` 而不是 `||`：两道判据的返回值只有两种——`null`（放行）或一句非空
   * 中文，`??` 正好只认「上一道放行」，不必给一个不存在的「空串」留后路。
   *
   * 两道门各说各的事（owner 2026-11-10）：阶段门只说「现在这个阶段不能生成 + 在收集里
   * 新建一条」，六问门只说「缺哪三格 + 补完才能评估」。任何一句都不许承诺状态机里
   * 不存在的边（比如「退回收集」）——那是空头支票。
   */
  // 判据读的是对外的 camelCase 字段名，而这一行是库里的 snake_case：直接把 row 交给
  // `evaluateLock` 会让 `edgeCases` / `outOfScope` 永远读成 undefined——六问改必填那天
  // 的症状是「六格都填了，抽屉还说要补两条」。映射写在这里，与 `lock.ts` 的 `briefOf` 同义。
  const evaluateReason = evaluateStageLock(row.state) ?? evaluateLock({
    context: row.context,
    problem: row.problem,
    outcome: row.outcome,
    surfaces: row.surfaces,
    edgeCases: row.edge_cases,
    outOfScope: row.out_of_scope,
  });

  const similar = (await findDuplicates(db, row.title)).filter((item) => item.id !== row.id);
  return {
    id: row.id,
    number: Number(row.number),
    title: row.title,
    duplicates: similar,
    state: row.state,
    stateLabel: STATE_LABEL[row.state],
    days,
    info: {
      // Ruling 1：type 可空，标签与「未指定」都从 `requirements/type.ts` 来（唯一来源）。
      type: row.type,
      typeLabel: typeLabel(row.type),
      typeSuffix: typeSuffix(row.type),
      requester: row.requester,
      owner: row.owner,
      ownerLine: row.owner_line,
      ownerLineLabel: lineLabelOf(row.owner_line),
      prdUrl: row.prd_url,
      remark: row.remark,
      legacyRef: row.legacy_ref,
      platforms: normalizePlatforms(row.platforms),
      platformsLabel: platformsLabel(normalizePlatforms(row.platforms)),
      configCheck: row.config_check,
      configCheckLabel: configFieldLabel(row.config_check),
      configSheetUrl: configSheetUrl(),
      priority: normalizePriority(row.priority),
      priorityLabel: priorityLabel(normalizePriority(row.priority)),
      // Ruling 3：来源（六类之一，null = 未标注）。
      source: row.source,
      // 认不出的历史值原样显示（`sourceLabel` 的兜底就是 `key` 本身），不折成 null：
      // 一次「这一格读不出来」不该等于「这一格没标」。
      sourceLabel: sourceLabel(row.source),
      sourceNote: row.source_note,
      skipReason: row.skip_reason,
      stateLabel: STATE_LABEL[row.state],
      stateEnteredAt: row.state_entered_at,
      createdAt: row.created_at,
      days,
    },
    commit: {
      release: row.release_id === null
        ? null
        : {
          id: row.release_id,
          name: row.release_name ?? '',
          windowStart: row.window_start ?? '',
          releaseDate: row.release_date ?? '',
        },
      testAt: row.commit_test_at,
      testAtLabel: formatMonthDay(row.commit_test_at),
      dueAt: row.commit_due_at,
      dueAtLabel: formatMonthDay(row.commit_due_at),
      timeUsed: timeUsed(row.window_start, row.commit_due_at),
    },
    description: {
      context: row.context,
      problem: row.problem,
      outcome: row.outcome,
      surfaces: row.surfaces,
      edgeCases: row.edge_cases,
      outOfScope: row.out_of_scope,
    },
    // 三行并发 stat：一次请求只多三个 `stat(2)`，而串行写会让抽屉多等两个来回。
    //
    // 2026-11-10：评估那一行的理由算在**这里**、只算一次（两道门，见 `evaluateReason`）。
    // 评审 / 走查拿到的是 null——它们的输入不是六问，把同一句话挂在它们身上是错的。
    refs: await Promise.all([
      artifactRef('evaluate', '评估材料', byStage.get('evaluate') ?? [],
        running.get('evaluate') ?? null, currentHash, evaluateReason),
      artifactRef('review', '评审材料', byStage.get('review') ?? [],
        running.get('review') ?? null, currentHash, null),
      artifactRef('inspect', '走查材料', byStage.get('inspect') ?? [],
        running.get('inspect') ?? null, currentHash, null),
    ]),
    review,
    events: eventRes.rows.map((e) => ({
      seq: Number(e.seq),
      type: e.type,
      ...describe(e.type, parsePayload(e.payload)),
      actor: e.actor,
      at: e.at,
      dateLabel: formatMonthDay(e.at) ?? '—',
    })),
    actions,
    permissions,
  };
}
