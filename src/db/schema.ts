import { sql } from 'drizzle-orm';
import {
  check, jsonb, pgTable, pgSequence, primaryKey, uuid, text, timestamp, integer, index, uniqueIndex, boolean,
} from 'drizzle-orm/pg-core';

/**
 * 两把并发安全的编号来源。
 *
 * 为什么不是 `max(col)+1`：那是一次无锁的「读—算—写」，两个事务读到同一个 max
 * 就会算出同一个值，输的那个撞唯一约束（events_pkey / requirements_number_unique）。
 * 行锁救不了它——不同的需求是不同的行，彼此之间根本没有互斥。
 *
 * 序列的 nextval 是原子的、不参与事务：并发调用只会拿到不同的值，回滚也不归还
 * （于是编号会有空洞，这是刻意的：编号的唯一用途是标识，不是计数）。
 *
 * OWNED BY 由迁移手写（drizzle 不表达 ownership）：`truncate ... restart identity`
 * 只重置「属于被清空表的」序列，测试靠它把编号复位到 1。
 */
export const eventsSeqSeq = pgSequence('events_seq_seq');
export const requirementsNumberSeq = pgSequence('requirements_number_seq');

/**
 * 花名册（P4-04 起它同时是账号表）。
 *
 * 四列是这一轮加的，各自的理由：
 *
 * - `line`：**人也属于条线**，不只是评审人。`feature` / `commercial` / null。PM 有
 *   条线（王妍在商业线、吕品在功能线……），条线负责人的 `line` 与他的角色必须对应。
 *   它参与两件事：负责人转交时「只能在自己这条线内转」（见 `core/auth/roles.ts` 的
 *   `can`），以及界面按线筛人。**权限判断不看这一列**——「谁是这条线的负责人」由
 *   `role` 决定（`feature_reviewer` / `commercial_reviewer`），那是唯一的映射来源；
 *   两列同时存在时，role 是权威，line 是展示与招聘（转交/建人）用的。
 * - `password_hash`：null = 这个账号还没有密码（老数据、或刚建还没设密码）。null
 *   一律按「登录失败」处理，绝不当成「空密码可以登」。格式见
 *   `src/core/auth/password.ts`（scrypt + 每人一个盐，参数写进串里，改参数不炸老行）。
 * - `password_updated_at`：改密码的时刻。它只有一个用途——审计（谁什么时候重置过）。
 * - `notify_prefs`：JSON 文本，P4-07 起是**两个频道 × 三档**：
 *   `{"site":"key","wecom":"key"}`（站点铃铛 / 企微推送 × 全部 / 只关键 / 关）。
 *   null 与缺字段都等于 `key`（只收「需要我动手」与「有结果」两类），这是产品定的
 *   默认档：默认给 `all` 会把超管按 48 条的量淹掉。为什么是文本而不是几张枚举列：
 *   口味会长（P4-03 只有两个布尔，这一轮是三档 × 两频道），每加一格就改一次表结构；
 *   解释权在 `src/core/notify/prefs.ts`，改口径不用改表（与 `app_settings.value`
 *   同一条理由）。校验在写入端（服务层），读侧对认不出的值一律回落 `key`。
 * - `deactivated_at`：**停用，不硬删**。`requirements.owner_member_id`、
 *   `review_assignments.reviewer_member_id`、`mcp_tokens.member_id` 三处外键都指着
 *   这一行，硬删要么被拦住，要么把「谁在哪天承诺了什么」一起删掉——那正是这个系统
 *   存在的意义。停用后：登录被拒（与密码错同一句话）、不再收通知、不出现在负责人
 *   下拉里；历史行仍然指向他。
 */
export const members = pgTable('members', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /**
   * **登录名**（P4-08）：`<拼音>@123pan.com`，公司的统一口径。
   *
   * 为什么把登录名从 `name` 挪到这一列：`name` 是**人**的名字，它要出现在事件流、
   * 权限判断、通知里的「这条欠谁一个动作」上；把名字当凭证意味着「重名即冲突」
   * （吕 … 这类名字在公司里真会撞），也意味着改一次显示名就是改一次登录名。
   * 现在两者分开：凭证是这一列（唯一、稳定、不可改），身份仍然是 `name`
   * （`events.actor` 按名字写、`memberByName` 按名字查、MCP token 的 `member` 也是名字）。
   *
   * 存**小写**，查的时候把输入也折成小写：邮箱的本地部分技术上区分大小写，但在这里
   * 区分它只会制造「明明填对了却进不去」。拼音来自企业微信通讯录，不猜。
   */
  email: text('email').notNull(),
  // 'product_owner' | 'feature_reviewer' | 'commercial_reviewer' | 'pm'
  role: text('role').notNull(),
  // 'feature' | 'commercial' | null
  line: text('line'),
  passwordHash: text('password_hash'),
  passwordUpdatedAt: timestamp('password_updated_at', { withTimezone: true }),
  /**
   * 会话纪元：签发 cookie 时那一瞬间的值会写进票据，每次请求都拿它跟这一列比。
   *
   * 为什么需要它：cookie 是**无状态**的，签名一发出就管 12 小时。改角色、改条线、
   * 重置密码这些事在那 12 小时里发生了，旧 cookie 仍然能验过——实测就是房超被改成
   * PM 之后仍然是登录态，直到他自己重新登录。降权不及时等于没降权。
   * 改这些字段时把这一列往前推（`now()`），旧票立刻对不上，等于把人踢下线。
   */
  sessionEpoch: timestamp('session_epoch', { withTimezone: true }).notNull().defaultNow(),
  /**
   * JSON 文本，P4-07 起是**两个频道 × 三档**：`{"site":"key","wecom":"key"}`。
   *
   * 解释权在 `src/core/notify/prefs.ts`：读不懂 / 缺字段 / 老形状一律回落到 `key`，
   * 不抛——一个读不懂的设置不该让通知静默消失。
   */
  notifyPrefs: text('notify_prefs'),
  /**
   * 企微通讯录里的 userid（P4-07）。null = 还没对上账号。
   *
   * 为什么要缓存：`wecom-cli contact users search` 是一次网络往返，而推送每次都要
   * 知道「发给谁」。名字→userid 只解析一次，之后只读这一列。
   * 企微的显示名带部门前缀（`产品经理-吕品`），所以匹配规则在
   * `src/core/notify/wecom.ts` 里，不在这一列上。
   */
  wecomUserId: text('wecom_userid'),
  /**
   * 上一次尝试解析 userid 的时刻（成功留档，失败也留档）。
   *
   * 失败也要写：它是「别再在这一个人身上反复问」的唯一依据，也是排查时说得出
   * 「上次试是什么时候」的那一格。失败原因不进这一列（它会过期），进
   * `notify_deliveries.error`。
   */
  wecomLookupAt: timestamp('wecom_lookup_at', { withTimezone: true }),
  /**
   * 这个人自己的群机器人 webhook（2026-11-10）。null = 没有，走共用的那条（CLI + userid）。
   *
   * 为什么允许每人一条：共用的机器人是**部署**的身份，消息从它发出去，收件人栏里
   * 永远是同一个名字；而一个组想用自己的机器人做分流（不同组进不同的群）时，
   * 只能改代码。存这一列之后，「谁的消息发到哪」变成一个人的属性。
   *
   * 存的是完整 URL（含 key），因为它就是要被 `POST` 的那串地址；界面上**永远只显示
   * 掩码**（`maskWebhook`：域名路径照给，`key` 只留末 4 位）——一条 webhook 等于一个
   * 可以往群里发消息的凭证，整串回显一次就多一个能把它读走的地方。
   */
  wecomWebhook: text('wecom_webhook'),
  deactivatedAt: timestamp('deactivated_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  /**
   * 角色的 CHECK：四个值是服务层 `ROLES` 的同一份词表。它挡住绕过服务层的写入
   * （脚本直连、手改），与 `uemaster_jobs.status` 那条同一条口径——服务层给中文，
   * 库这一层守底线。
   */
  roleCheck: check(
    'members_role_check',
    sql`${t.role} in ('product_owner', 'feature_reviewer', 'commercial_reviewer', 'pm')`,
  ),
  lineCheck: check(
    'members_line_check',
    sql`${t.line} in ('feature', 'commercial')`,
  ),
  /** 名字是**身份**（事件、权限、通知）：同名的两个人无法区分，登录会取决于 `order by id limit 1`。 */
  nameUnique: uniqueIndex('members_name_unique').on(t.name),
  /**
   * 邮箱是**凭证**（P4-08）。唯一索引是「一个邮箱一个账号」的唯一保证：登录要先按
   * 邮箱取行，撞车的话取到的是哪一行取决于执行计划，而「我是谁」不能靠运气。
   */
  emailUnique: uniqueIndex('members_email_unique').on(t.email),
}));

/**
 * 版本（发版窗口）。
 *
 * P4-02 起多了三列：
 * - `goal` / `note` 是**版本自己的描述**，不是需求描述的一部分。owner 的原话是
 *   「新建版本时告诉最近一个版本是几号到几号」——那是对**上下文**的要求，而上下文
 *   的另一半恰恰是「这一版想干什么」。两列都可空：老版本行没有它们，也不该因为
 *   少一段描述就不能用。
 * - `deleted_at` 是软删除。版本行被需求通过 `requirements.release_id` 引用，
 *   `events` 里也有它的名字；硬删会把那些引用断在一个不存在的主键上（或者被外键
 *   直接拦住），于是「删掉一个建错的版本」会变成「删不掉」。软删之后读侧一律
 *   `deleted_at is null`，被删的版本从版本页、看板的版本标签、排期下拉里一起消失，
 *   但那条需求、那条事件仍然指向同一个 id。
 */
export const releases = pgTable('releases', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
  releaseDate: timestamp('release_date', { withTimezone: true }).notNull(),
  goal: text('goal'),
  note: text('note'),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const requirements = pgTable('requirements', {
  id: uuid('id').primaryKey().defaultRandom(),
  // PAN-1、PAN-2…：值来自 requirements_number_seq，不扫 max。
  number: integer('number').notNull().default(sql`nextval('requirements_number_seq')`),
  title: text('title').notNull(),
  /**
   * 类型（Ruling 1，2026-11-08 起**可空**）：`commercial` / `feature` / null。
   *
   * 它**不承载权限**：P4-06 之后派单与「这条需求是不是你的」都锚在负责人那一行的
   * `members.line`（见 `auth/roles.ts`、`read/notify.ts`），类型只剩一条内容属性。
   * 所以 `null` 是一个真值（「还没说要算商业还是功能」，界面写「未指定」），不是
   * 缺失数据，也不该拦住流程——`inbox → design` 上那道 `guard: 'type'` 一并摘掉了
   * （见 `state-machine.ts`）。词表与标签在 `requirements/type.ts`。
   *
   * 不参与指纹（`fingerprint.ts` 文件头：type 不是「描述」），所以补上 / 清掉类型
   * 都不会把已有产物打成「需求已更新」。
   */
  type: text('type'),                                        // commercial | feature | null
  state: text('state').notNull(),
  configCheck: text('config_check', { enum: ['none', 'pending', 'passed'] }),
  stateEnteredAt: timestamp('state_entered_at', { withTimezone: true }).notNull().defaultNow(),
  requester: text('requester').notNull(),                    // 只是字段，不是账号
  ownerMemberId: uuid('owner_member_id').references(() => members.id),
  prdUrl: text('prd_url'),
  /**
   * 备注（2026-11-10）：录入时随手记的一句上下文。
   *
   * 它**不是**第七问：六问各自对应生成链路上会猜错的一处，备注谁都不喂——它只去一个
   * 地方，企微汇总表最后一列（`sheet_sync` 那条台账写出去的那一行）。所以它不进
   * `DESCRIPTIVE_FIELDS`（那张表被表单、抽屉、指纹、事件短名共用），也不参与指纹。
   */
  remark: text('remark'),
  skipReason: text('skip_reason'),
  releaseId: uuid('release_id').references(() => releases.id),
  commitTestAt: timestamp('commit_test_at', { withTimezone: true }),
  commitDueAt: timestamp('commit_due_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),

  /**
   * 六个描述性问题（P4-02）：录入面唯一可编辑的东西。
   *
   * 为什么是这六问、为什么是**可空文本**而不是非空：
   * - 六问的用途只有一个——把「生成材料的 agent 需要知道的上下文」从人的脑子里
   *   搬到库里。缺哪一问，生成就会在那一处猜（`surfaces` 缺 → 流程图里会出现不存在
   *   的页面；`outcome` 缺 → 边界与异常只能靠猜），所以界面在缺的时候给一行提示；
   *   但**录入不该被拦下**：真实的需求常常是先建一条再补描述，把六问做成必填只会
   *   逼人造六个「无」。
   * - 可空而不是 not null default ''：历史行没有这些值，加非空列要回填一个假值
   *   （''），而 '' 与 null 在语义上是同一件事——「没写」。指纹函数因此把两者
   *   哈希成同一个值（见 `src/core/requirements/fingerprint.ts`）。
   * - 全部是 `text`：一问就是一段话，长度不设上限；界面里是 textarea。
   *
   * 列名与语义一一对应，界面上的标签就是这里注释的中文（两处只有一个来源：
   * `src/core/requirements/manage.ts` 的 `FIELD_FIELDS`）。
   */
  context: text('context'),          // 谁在什么情况下用
  problem: text('problem'),          // 现在怎么做 / 哪不好
  outcome: text('outcome'),          // 做成什么样算成功
  surfaces: text('surfaces'),        // 涉及哪些页面 / 入口
  edgeCases: text('edge_cases'),     // 失败 / 空 / 无权限怎么办
  outOfScope: text('out_of_scope'),  // 这次不做什么

  /**
   * 平台（P4-08）：这条需求要落在哪几个端上。
   *
   * **为什么是 `text[]` 而不是 jsonb**：值来自一份**固定词表**（`web` / `mobile` /
   * `pc` / `mini` / `backend` / `admin` / `manager` / `frontend` / `h5` / `open` /
   * `harmony` / `tv`，见 `requirements/platforms.ts`），
   * 是一组**无序、去重、可判等**的标签——正是数组的形状。jsonb 在这里没有好处：
   * 词表固定，不需要嵌套结构；而 jsonb 会把「两个值相等吗」变成一次 JSON 归一，
   * 数组的 `=` 与 `@>` 是原生语义。代价是它不参与 `text` 的排序/比较习惯，但那两件
   * 事在这一列上都不存在。
   *
   * `not null default '{}'`：空数组 = **未标注**，这是真实状态（老需求、以及「就是不
   * 知道落在哪几个端」）。同一条理由让指纹把 null 与 `[]` 哈希成同一个值（见
   * `requirements/fingerprint.ts`）：否则「打开表单、什么都不改、保存」会把所有产物
   * 打成「需求已更新」。
   *
   * 词表在库里**没有 CHECK**：它是服务层的一份常量，加一个平台（比如鸿蒙）不该是
   * 一次迁移。写入端（`manage.ts` / `create.ts`）按词表过滤，读侧认不出的值原样跳过。
   */
  platforms: text('platforms').array().notNull().default(sql`'{}'::text[]`),

  /**
   * 优先级（P4-09）：`p0` / `p1` / `p2` / `p3` / `green`（界面标签 P0 / P1 / P2 /
   * P3 / 绿色通道）。词表在 `src/core/requirements/priority.ts`。
   *
   * **可空**，而且空值是常见的：生产库 803 条里有 3 条没有优先级，另外 178 条连
   * 描述都没写。加一列并回填一个假值（'' 或 'p2'）等于替 3 条需求编一个优先级，
   * 那是数据造假；null 才是「还没定」。指纹把 null 与 '' 哈希成同一个值
   * （见 `fingerprint.ts`），所以「打开表单、什么都不改、保存」不会把产物打成
   * 「需求已更新」。
   *
   * 与 `platforms` 一样，**库里没有 CHECK**：词表是服务层的一份常量，改词表不该是
   * 一次迁移。写入端（`create.ts` / `manage.ts`）按词表校验（认不出的值**报错**，
   * 不是静默丢掉——单选被丢掉等于把一次表态变成没表态）。
   */
  priority: text('priority'),

  /**
   * 来源（Ruling 3）：这条需求是谁提的 / 从哪来的。
   *
   * 六类 + 自定义：线上问题 / 客服反馈 / 领导需求 / 需求挖掘 / 技术反馈 / 其他。
   * 词表在 `src/core/requirements/source.ts`，**库里没有 CHECK**（与 `platforms` /
   * `priority` 同一条理由：加一类来源不该是一次迁移）；写入端（`create.ts`）按词表
   * 校验且认不出的值**报错**（单选被静默丢掉等于把一次表态变成没表态）。
   *
   * **可空，而且空是常见的**：803 条迁移数据里 463 条从来没有过来源，12 条演示数据
   * 也没有。`null` = 未标注，界面写「未标注」，不编。
   *
   * 存中文而不是英文键的理由写在迁移 0022 的注释里：六类里只有两类在老系统有英文键
   * （`online_issue` / `original`），「原创 → 需求挖掘」是一次判断而不是一次翻译。
   */
  source: text('source'),

  /**
   * 来源 = 其他 时的一句自述（Ruling 3）。
   *
   * 与 `source` 分开两列而不是塞进一个「其他：xxx」的串：词表要能按 `source` 分组
   * 统计（`select source, count(*)`），自述是自由文本，两者混在一列会让那句统计永远
   * 需要正则。服务层不强制「只有其他才有它」——静默丢掉调用方给的一句话比留着更坏。
   */
  sourceNote: text('source_note'),

  /**
   * 交付模式（2026-12-10）：`release`（标准迭代，时钟按版本日期推进）| `adhoc`（非迭代/临时插单，
   * 不挂版本、由人手动开始开发与确认上线，时钟不干涉也不报缺版本告警）。
   */
  deliveryMode: text('delivery_mode').notNull().default('release'),

  /**
   * 软删除（P4-02）。
   *
   * 只软删、不硬删：`events` 用 `requirement_id`（无外键、可空）指向需求，
   * `uemaster_artifacts` / `uemaster_jobs` / `prd_snapshots` / `review_assignments`
   * 四张表都是外键引用。硬删要么被外键拦住，要么把「谁在哪天承诺了什么」这条
   * 审计线一起删掉——那正是这个系统存在的意义。所以删除 = 打一个时间戳，
   * 读侧一律 `deleted_at is null`。
   */
  deletedAt: timestamp('deleted_at', { withTimezone: true }),

  /**
   * 迁移溯源（P1）：这一行是从哪儿搬来的 —— 线上 Flower 那张 `requirements.id`（uuid）。
   *
   * null = **本系统自己建的需求**（界面上录的、MCP 建的、种子数据）。非 null = 从
   * 老系统搬来的，值就是老库那一行的 uuid。三件事靠它，缺一不可：
   *
   * - **幂等**：`migrate-flower.ts` 只插「`legacy_ref` 还不在库里」的行。以前这件事
   *   靠 `events` 里 `requirement.migrated` 的 payload（`->> 'sourceId'`）兜：能算，
   *   但那是**从副作用反推事实**——手工删掉事件、或用别的方式写了事件，幂等就断了。
   *   写在被搬的那一行身上才是「这条搬过没有」的唯一答案。
   * - **回滚**：`delete from requirements where legacy_ref is not null` 精确删掉搬来的
   *   803 条，一条演示数据都不碰。这是这次迁移唯一可接受的撤销方式（不许按 created_at
   *   或 number 猜——那两条都会连坐真实数据）。
   * - **核对**：逐条 `legacy_ref → state/priority/platforms` 与 dry-run 基线对账，
   *   分布对不上时能点名是哪一条。
   *
   * 为什么是 `text` 而不是 `uuid` 类型：它是**外部系统的标识**，我们不该对它做 uuid
   * 语义（也不该因为老库哪天出现非 uuid 的 id 就写不进来）。这里只当不透明字符串用。
   */
  legacyRef: text('legacy_ref'),
}, (t) => ({
  numUnique: uniqueIndex('requirements_number_unique').on(t.number),
  /**
   * 非空即唯一：同一行老数据只许搬进来一次（`legacy_ref` 有值时才建索引，所以
   * 本系统自建的那些 null 行不受影响——普通唯一索引会把它们当成「重复的 null」而
   * 在第二行就报错，那是这个索引必须带 `where` 的唯一原因）。
   */
  legacyRefUnique: uniqueIndex('requirements_legacy_ref_unique')
    .on(t.legacyRef)
    .where(sql`${t.legacyRef} is not null`),
}));

export const reviewAssignments = pgTable('review_assignments', {
  id: uuid('id').primaryKey().defaultRandom(),
  requirementId: uuid('requirement_id').notNull().references(() => requirements.id),
  reviewerMemberId: uuid('reviewer_member_id').notNull().references(() => members.id),
  verdict: text('verdict'),                  // handed | passed | rejected | voided
  reason: text('reason'),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
}, (t) => ({ byReq: index('review_assignments_req').on(t.requirementId) }));

/**
 * UEmaster 产物：只存链接，不存正文（spec §5）。
 *
 * 同一 (requirement_id, stage) 允许多行：重做一次就是一条新版本，读侧取最新一条
 * （见 `src/core/uemaster/list.ts`）。所以这里是普通索引而不是唯一索引——写成
 * 唯一就再也交不了第二版，而「重做」是常态。
 *
 * stage 的 CHECK 写在表上、也写在服务层（attach.ts）：服务层给中文错误，CHECK 守住
 * 绕过服务层的写入（脚本、MCP 之外的直连）。
 */
export const uemasterArtifacts = pgTable('uemaster_artifacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  requirementId: uuid('requirement_id').notNull().references(() => requirements.id),
  stage: text('stage').notNull(),            // evaluate | review | inspect
  url: text('url').notNull(),                // http(s) 完整链接，或 / 开头的站内路径
  createdBy: text('created_by').notNull(),   // 成员名或 'agent'
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /**
   * 这份产物是照着哪一版描述生成的 = 那一刻需求的指纹（P4-02）。
   *
   * `src/core/requirements/fingerprint.ts` 的 sha256（十六进制）。读侧拿它与**当前**
   * 描述的指纹比：相等 → 产物还是新的；不等 → 「需求已更新」；null → 「版本未知」
   * （P4-02 之前落库的行，以及绕过生成器直接 attach 的行）。
   *
   * 为什么存成列、而不是在读的时候比对 `created_at` 与 `requirements` 的更新时间：
   * 时间先后**不等于**内容变了——改一个字再改回来，时间戳变了，产物却仍然是照它生成的。
   * 内容指纹是这件事唯一的正确答案。
   *
   * 为什么可空、且不允许「就地推算」：生成要跑 2–3 分钟，attach 发生在**之后**；
   * 若在 attach 那一刻现算指纹，中途有人改了描述，这次生成就会被记成「照着新版做的」。
   * 指纹必须在**读需求的那一刻**取（见 `start.ts` / `compose.ts` 的 loadRequirement），
   * 拿不到就存 null —— 存一个编出来的值比存 null 坏得多。
   */
  inputHash: text('input_hash'),
  /**
   * 这一行的内容**已经不在磁盘上了**（2026-11-10 的第一次纠正）。
   *
   * 2026-11-10 之前产物按固定文件名落盘（`evaluate.html`）：同一条需求生成两次，库里
   * 两行、盘上一份文件，后一份把前一份覆盖掉。那些更早的行指向的文件现在装的是**后来
   * 那一版**的内容——库里说「存过两版」而事实上只有一版可读。
   *
   * 这一列由迁移 0036 按「同一 (requirement, stage, url) 组里除最新一行之外」算出来并
   * 落库，读侧只原样带出、不推算、不猜测：**不编内容，也不假装它们还是不同的版本**。
   * 抽屉里那句「更早的版本内容已被覆盖，无法恢复（当时按固定文件名保存）」就是它的
   * 唯一用途。新的产物不会再出现 true（文件名带版本号，见 `uemaster/versions.ts`）。
   */
  contentLost: boolean('content_lost').notNull().default(false),
}, (t) => ({
  stageCheck: check(
    'uemaster_artifacts_stage_check',
    sql`${t.stage} in ('evaluate', 'review', 'inspect')`,
  ),
  byReq: index('uemaster_artifacts_req').on(t.requirementId, t.stage, t.createdAt.desc()),
}));

/**
 * 一次「让 Flowers 自己生成材料」的作业（P2.6）。
 *
 * 为什么作业要落库、而不是一个进程内的 promise：生成由 `claude -p` / `codex exec`
 * 这种 CLI 跑，几十秒到几分钟；它必须活过发出请求的那次 HTTP 往返（worker 是
 * detached 的），而界面要能问「那次生成怎么样了」。进程的内存里没有答案，只有这一行有。
 *
 * 三条约束各有分工：
 * - `status` 的 CHECK 让库自己拒绝第四种状态（服务层同时给中文错误，与 artifacts 同一条口径）。
 * - `(requirement_id, stage) where status='running'` 的唯一索引是**并发兜底**：
 *   服务层先 `select ... for update` 住需求行再查 running，是为了给用户一句中文；
 *   这条索引保证即使有人绕过服务层（脚本直连），同一个阶段也不会同时跑两次。
 * - `artifact_id` 可空且指向 `uemaster_artifacts`：成功才有产物；失败的那一行
 *   必须留着（error 里是用户要读的原因），不能因为「没产物」就被删掉。
 *
 * 行只增不改语义：一次生成一行。`finished_at` 为空就是还在跑（或进程被杀了，
 * 由 `uemaster/liveness.ts` 的孤儿回收把它收成 failed——2026-11-10 起不再等
 * 下一次 `startGeneration`：读侧就会自愈）。
 *
 * ## 2026-11-10：`worker_pid` / `heartbeat_at` / `canceled`
 *
 * 事故形状：dev server 重启把 detached worker 带走了，库里留下一条 running 行，
 * 抽屉里「正在生成页面片段 1:29:12」转了 90 分钟，谁都停不下来。两个新列就是
 * 「这条作业还有没有人在替它干活」的证据：
 *
 * - `worker_pid`：谁在跑。`process.kill(pid, 0)` 能回答「它还活着吗」，而 pid 死了
 *   意味着**再没有任何进程会写这一行**——这不是「未知」，是确定的死。
 * - `heartbeat_at`：最后一次「我还活着」的时刻。pid 可空（老行、spawn 竞态），
 *   心跳是那一格的补位；也是「活着但卡住」的唯一线索。
 * - `canceled`：用户按了「停止」。它必须是一个**自己的状态**，不能折成 failed：
 *   用户停的和程序失败的，界面上是两句不同的话，历史里也不该混。
 */
export const uemasterJobs = pgTable('uemaster_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  requirementId: uuid('requirement_id').notNull().references(() => requirements.id),
  stage: text('stage').notNull(),            // evaluate | review | inspect
  status: text('status').notNull(),          // running | done | failed | canceled
  error: text('error'),                      // 失败原因原文（CLI 的 stderr 尾巴）
  artifactId: uuid('artifact_id').references(() => uemasterArtifacts.id),
  /**
   * 跑这条作业的 worker 进程号（可空：老行、或 spawn 之后还没写回的那一瞬）。
   *
   * 为什么记 pid 而不是只靠时间：时间只会说「它跑了很久」，pid 说的是「没有人在跑」。
   * 前者只能等一个阈值，后者是立刻可判的事实。
   */
  workerPid: integer('worker_pid'),
  /** worker 最后一次报到（`running` 时每 15 秒一次）。见 `uemaster/liveness.ts`。 */
  heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
}, (t) => ({
  statusCheck: check(
    'uemaster_jobs_status_check',
    sql`${t.status} in ('running', 'done', 'failed', 'canceled')`,
  ),
  stageCheck: check(
    'uemaster_jobs_stage_check',
    sql`${t.stage} in ('evaluate', 'review', 'inspect')`,
  ),
  runningUnique: uniqueIndex('uemaster_jobs_running_unique')
    .on(t.requirementId, t.stage)
    .where(sql`${t.status} = 'running'`),
  byReq: index('uemaster_jobs_req').on(t.requirementId, t.stage, t.createdAt.desc()),
}));

/**
 * 一次作业里**每一次对外动作**的痕迹（P2.13）。
 *
 * 为什么要有它：`uemaster_jobs.error` 只留得下**最后**那句话。一次生成最多问模型 3 次
 * 图 + 2 次页面 + 1 次构建，前几次被拒的原因（「只有 2 个节点、1 条连线」「这一页没有
 * 用 wt- 类」）在原来的形状里全部蒸发，于是 owner 看到「生成失败：…」时无法判断
 * 是「模型一直画不对」还是「key 没余额」。
 *
 * 为什么**不存提示词与回话**：提示词里是整份 PRD 与节点清单（几万字符），回话是 HTML；
 * 存下来会把这张表变成一个语料库，而排查要的是三个数字：问了多少、答了多少、卡在哪。
 * `prompt_chars` / `output_chars` 足够看出「模型返回了空内容」与「模型根本没写完」。
 *
 * 一行 = 一次模型调用或一次构建。`error` 就是**这一次**被拒/失败的那句话（成功为 null），
 * `attempt` 是这一阶段内的第几次（1 基）。作业最终那句话仍然只在 `uemaster_jobs.error`。
 */
export const uemasterJobAttempts = pgTable('uemaster_job_attempts', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobId: uuid('job_id').notNull().references(() => uemasterJobs.id, { onDelete: 'cascade' }),
  attempt: integer('attempt').notNull(),     // 阶段内的第几次（1 基）
  phase: text('phase').notNull(),            // flow | pages | build | locate | verify | findings
  model: text('model').notNull(),            // 这一次用的模型名（换模型后旧行仍有意义）
  promptChars: integer('prompt_chars').notNull(),
  outputChars: integer('output_chars').notNull(),
  error: text('error'),                      // null = 这一次通过了
  ms: integer('ms').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  phaseCheck: check(
    'uemaster_job_attempts_phase_check',
    sql`${t.phase} in ('flow', 'pages', 'build', 'locate', 'verify', 'findings')`,
  ),
  byJob: index('uemaster_job_attempts_job').on(t.jobId, t.id),
}));

export const events = pgTable('events', {
  // 单调递增：值来自 events_seq_seq，不扫 max。
  seq: integer('seq').primaryKey().default(sql`nextval('events_seq_seq')`),
  requirementId: uuid('requirement_id'),
  actor: text('actor').notNull(),
  type: text('type').notNull(),
  payload: text('payload').notNull(),        // JSON 字符串
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 站内通知的**已读位置**（P4-03）。
 *
 * 这张表里没有一条通知。通知是从 `events` 派生出来的（「这条事件该通知谁」是
 * 需求的函数，见 `src/core/read/notify.ts`），这里只记一个**水位线**：
 * 每个人读到事件流的哪一格。于是：
 * - 历史是免费的——第一次打开的人会看到所有曾经点到他的事件，因为派生是在读的
 *   那一刻做的，不是写入的那一刻；
 * - 没有第二份副本可以漂移——规则改了，旧事件按新规则重新解释（这是刻意的取舍：
 *   宁可让历史换一种说法，也不要让库存一份永远对不上的影子）。
 *
 * 主键就是 `member_id`：一个人一个水位线。`last_seq` 是 events.seq 的**闭区间右端**，
 * 读 = `seq <= last_seq`。单调不回退（写路径用 greatest 夹住），因为「已读」在
 * 一个水位线上只能表达「到这里为止」，表达不了洞——点一条新通知会把更早的一起
 * 认掉，这正是水位线的语义，报告里写明了为什么接受它。
 *
 * `updated_at` 只用于排查（什么时候读到这里的），读路径不看它。
 */
export const notificationReads = pgTable('notification_reads', {
  memberId: uuid('member_id').primaryKey().references(() => members.id),
  lastSeq: integer('last_seq').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 一次推送的痕迹（P4-07）。
 *
 * 为什么必须有这张表：企微的发送接口**不幂等**——我们这边没有一个「这条已经发过」的
 * 记号，一次重启、一次 tick 重叠、一次网络超时后重跑，都会让人收到第二条一模一样的
 * 推送。唯一索引 `(member_id, event_seq, channel)` 就是那个记号：同一格事件对同一个人
 * 在同一个频道上只可能有一行，于是「发过没有」永远只有一个答案。
 *
 * 三个状态各有分工：
 * - `sent`：CLI 回了 `success: true`。**只有它可以阻止下一次发送**——`sent_at` 是
 *   事后审计（什么时候发出去的），判定只看 `status`。
 * - `failed`：试过了，没成（CLI 报错 / 超时 / 没装 / 没授权）。`error` 是原文（已脱敏），
 *   下一次 tick 会**就地重试**（更新这一行，不是插第二行）。
 * - `skipped`：**没有尝试发送**，因为这一步缺前置（企微账号还没对上）。它与 `failed`
 *   分开，是为了让「我们没试」与「试了没成」在报告里不是一个数字。
 *
 * `event_seq` 不建外键：事件流是账本，投递是账本上的批注；批注不该反过来约束账本
 * （也免得 events 的 truncate/归档把审计行一起带走）。`member_id` 有外键，因为一行
 * 投递离开人就不可解释。
 */
export const notifyDeliveries = pgTable('notify_deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  memberId: uuid('member_id').notNull().references(() => members.id),
  /** `events.seq`：投递的对象是**一条事件**，不是「这条需求」。 */
  eventSeq: integer('event_seq').notNull(),
  channel: text('channel').notNull(),        // site | wecom
  status: text('status').notNull(),          // sent | failed | skipped
  /** 失败 / 跳过的那句话（已脱敏）。sent 时为 null。 */
  error: text('error'),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  channelCheck: check(
    'notify_deliveries_channel_check',
    sql`${t.channel} in ('site', 'wecom')`,
  ),
  statusCheck: check(
    'notify_deliveries_status_check',
    sql`${t.status} in ('sent', 'failed', 'skipped')`,
  ),
  /** 不重复发送的唯一保证。名字就是它的职责，报错里会带着它出现。 */
  onceUnique: uniqueIndex('notify_deliveries_once_unique')
    .on(t.memberId, t.eventSeq, t.channel),
  byMember: index('notify_deliveries_member').on(t.memberId, t.status),
}));

/**
 * 键值设置（P2.7 起）。
 *
 * 第一件住进来的东西是生成器命令（`generator.command`）与它上一次的测试结果
 * （`generator.test`）。为什么不新开两张列明确的表：设置这一层要回答的问题是
 * 「这个部署把这一格设成了什么」，键值表是它的最小形状；而键是**服务层常量**
 * （见 `src/core/uemaster/settings.ts`），不是散在代码里的字符串字面量。
 *
 * `value` 一律是文本：命令是一行 shell，测试结果是 JSON。库不解释它们——
 * 解释权在服务层，改口径不用改表。
 */
export const appSettings = pgTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * MCP 的 HTTP 端点用来换身份的 token（P4.1）。
 *
 * 为什么必须有一张表，而不是「一个环境变量里的密钥」：owner 选的是「整套状态机都
 * 交给 agent」——agent 能排期、能打回。而每一次这样的动作都会在 `events.actor` 上
 * 写下一行「谁承诺了哪一天」。一个匿名的共享密钥会让那一行失去意义，所以 token 必须
 * 绑到 `members` 上：**请求 → token → 成员 → actor**，服务层的签名一个字都不用改。
 *
 * 三条硬规矩：
 * - **只存 sha256**（`token_hash`），原文只在生成的那一秒出现在响应里。库被读走时，
 *  里面的东西换不成一个能用的 token。为什么不是 bcrypt/argon2：token 是 32 字节随机
 *  值，不是人选的密码——没有字典可查、没有彩虹表，sha256 的「太快」在这里不是缺点，
 *   而每次请求都要验一次，慢哈希会把每个 tools/call 拖上几十毫秒。
 * - **撤销是软删除**（`revoked_at`，不改行、不删行）：时间线上那句「这个 agent 交的材料」
 *   要能追到它当时用的是哪个 token。「删掉」会让这条线索断在一个不存在的主键上。
 * - `scopes` 是**单值**，不是数组：read ⊂ write 是包含关系，一次给两级
 *   等于给高的那一级。列名取复数是因为它取值来自那三个词的集合（与服务层
 *   `Scope` 类型同一份词表），不是因为它存了多个。
 *
 * 唯一索引落在 `token_hash` 上：查 token 是每个请求的第一件事，它必须是一次索引命中，
 * 而不是全表扫。
 */
export const mcpTokens = pgTable('mcp_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  tokenHash: text('token_hash').notNull(),
  memberId: uuid('member_id').notNull().references(() => members.id),
  label: text('label').notNull(),
  scopes: text('scopes').notNull(),          // read | write
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (t) => ({
  scopeCheck: check(
    'mcp_tokens_scopes_check',
    sql`${t.scopes} in ('read', 'write')`,
  ),
  hashUnique: uniqueIndex('mcp_tokens_hash_unique').on(t.tokenHash),
  byMember: index('mcp_tokens_member').on(t.memberId),
}));

/**
 * PRD 快照（P3.2）。
 *
 * 为什么要存正文而不是只存链接：PRD 是会改的，而走查/评审要回答的是「**这一版**
 * 的 PRD 与这份实现能不能对上」。只存 url 的话，同一个 url 明天读到的就是另一份
 * 文档，昨天的结论再也无法复现。
 *
 * 一条 fetch 一行（不是 upsert）：历史版本本身就有用——「这行是照着哪一版写的」
 * 要能回答，而 hash 相同的行由服务层去重（见 `src/core/prd/snapshots.ts`），
 * 不在库上做唯一约束。读侧取 `fetched_at` 最新的那一行。
 *
 * `fetched_at` 用 `clock_timestamp()` 而不是 `now()`：`now()` 是**事务开始**的时间，
 * 同一个事务里写两行会拿到同一个值，而这一列正是排序依据。`clock_timestamp()` 是
 * 语句时间（微秒级），两次相邻的 insert 不会撞在一起。
 *
 * `hash` 是 markdown 的 sha256（十六进制），存成文本而不是 bytea：它只用来比对，
 * 不参与计算。
 */
export const prdSnapshots = pgTable('prd_snapshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  requirementId: uuid('requirement_id').notNull().references(() => requirements.id),
  url: text('url').notNull(),
  markdown: text('markdown').notNull(),
  hash: text('hash').notNull(),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, (t) => ({ byReq: index('prd_snapshots_req').on(t.requirementId, t.fetchedAt) }));

/**
 * 迁移 0025 的种子表：老系统 PRD 链接与需求标题的**配对快照**。
 *
 * 它是「一次外部数据的搬运」留下的台账，不是应用数据：
 *
 * - 数据来自 Flower 的 `documents.title` / `documents.external_url`，由
 *   `scripts/prd-backfill.ts --emit` 生成 `src/db/seeds/prd-url-backfill.json`
 *   （203 条，一个标题一行）再装进来；应用代码**不读它**，它只被 0025 的
 *   `update ... from prd_url_backfill_seed` 读一次、以及被人查证时读。
 * - `title` 主键就是 0025 的判据之一：文档侧「同题唯一」由表的形状保证。
 * - 故意不在 `src/db/reset.ts` 的 `RESET_TABLES` 里（同索引表的理由）：
 *   `cascade` 带不到它，重灌演示库之后仍在；重建的代价是 `npm run prd:backfill`
 *   一条命令。清掉它只会让 0025「看起来跑过、其实什么也没填」。
 *
 * 为什么留在 schema 里而不是只写在迁移 SQL 里：`schema.ts` 是「库里有什么」的
 * 唯一文字来源，一张只存在于迁移文件里的表会让下一个人以为它不存在。
 */
export const prdUrlBackfillSeed = pgTable('prd_url_backfill_seed', {
  /** 文档标题 = 需求标题（全等，不 trim / 不归一化）。 */
  title: text('title').primaryKey(),
  /** `documents.external_url` 原文，一个字都不改写。 */
  url: text('url').notNull(),
  loadedAt: timestamp('loaded_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 静态索引（迁移 0029 建，0030 之后**它是这套索引唯一的表**）：一块 git blob → 它说了什么。
 *
 * 主键是 git 的 blob id —— **内容地址**，不是 `(repo, path)`。同一份内容出现在 40 个
 * 提交里、出现在两个仓里，都只有这一行。旧形状（`code_index`）按 `(repo, sha)` 存整棵
 * 树的快照，实测一次 1017–1330 ms，且改两个文件也要整份重建；owner 的规划是 139 个仓
 * 的规模，那笔账按「仓 × 提交」翻倍。这一层把它变成「一次解析、永久复用」。
 *
 * `imports` 存的是**未解析的**引用（说明符 / 本地名绑定 / 路由声明），不是解析后的仓内
 * 路径：解析需要整棵树，而同一块 blob 在两个仓里可能落到不同文件上——把某一仓的布局写进
 * 共享行，等于让另一个仓读错（详见 `core/codemirror/blob-index.ts` 与迁移 0029 的注释）。
 *
 * `parsed_at` 是「这块内容被解析的时刻」：它不变就是没被重新解析，用例靠它钉复用。
 *
 * **0030 删掉了 0029 里那张 `tree_entry`**（按提交的 `path → blob` 映射）：一个提交
 * 就是一整棵树（638 / 575 行），4 个提交 2422 行，倒推 139 个仓 × 几千个提交是几百万行，
 * 而它存的只是 git 用 0.3 秒就能重新列出来的东西。**解析内容是贵的，列树是便宜的**，
 * 所以装配时现读 `git ls-tree -r <sha>`，只把「内容 → 说了什么」缓存下来。
 */
export const blobIndex = pgTable('blob_index', {
  /** git blob id（`ls-tree -r -l` 的 oid 列）。**内容地址**：不按 repo、不按 path 分。 */
  blobSha: text('blob_sha').primaryKey(),
  /** 第一次见到这块内容时路径的扩展名（`ts` / `vue` / …）。符号抽取只关心它是不是 `.vue`。 */
  lang: text('lang'),
  /** 字节数，`CodeIndex.files[].size` 直接取它。 */
  size: integer('size').notNull(),
  /** 导出符号名（`["searchFiles","shareLink"]`）。 */
  symbols: jsonb('symbols').notNull(),
  /** `{ specs, locals, routes }`：向外的引用，全部**未解析**。 */
  imports: jsonb('imports').notNull(),
  /**
   * `.vue` template 里的组件使用（迁移 0032）：`[{ kind, name, line }]`。
   *
   * 可空是必须的：这一列出现**之前**写下的行没有它，读侧按 `[]` 处理（见
   * `blob-index.ts` 的 `readBlobRows`）。按 blob 存而不是按提交存，理由与 `symbols`
   * 同一个：同一块内容只该扫一次 template。
   *
   * **它不会自己回填**（I5）：写入是 `on conflict do nothing`、键是内容地址，内容不变
   * 就永远不重写，所以迁移 0032 之前索引过的仓这一列恒为 null，只有 `--force-reparse`
   * 能补。因此读侧不许把 null 读成「确实没有组件」：整仓为空时按「没读到」处理
   * （`copy.ts` 的 `pagesOutlineMissing` → 清单不完整）。
   */
  outline: jsonb('outline'),
  /** `pages.json` 自己说的页面清单（迁移 0032）：`[{ route, title, source }]`。 */
  pages: jsonb('pages'),
  parsedAt: timestamp('parsed_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 每个镜像仓最后一次检查的结果（迁移 0031）。**夜间索引写，读侧只读。**
 *
 * 存在的理由是一条真实的失败链：新鲜度是「服务器 cron 抓 → Mac 索引 → 材料写快照」，
 * 2026-11-08 第一环坏了（服务器的 `codeup.aliyun.com` 解析得出、HTTPS 连不上），三个仓
 * 全部 `rc=128`，唯一的痕迹是一份没人读的服务器日志；而材料上那句「代码快照较旧」
 * 只有**下次生成**时才出现——被动兜底。这张表把索引器**本来就知道**的那件事
 * （每个仓的 HEAD 是哪一天、这轮成不成、为什么不成）落成一行一仓，让
 * `core/codemirror/health.ts` 能把它变成一条主动通知（`mirror.stale`）。
 *
 * 两条容易写错的语义（迁移 0031 里也写了同一段）：
 *
 * 1. **`head_date` 是提交日期，不是检查时刻。** `checked_at` 每次覆盖，`head_date` 只在
 *    真的前进时变。「跑过了、但拉到的代码和上周一样」必须看起来像**旧**，否则这一层
 *    就白建了。
 * 2. **失败不清空 `head_sha` / `head_date`。** 一次 ssh 连不上的夜里读者仍要能说出
 *    「它停在 2026-10-21」——那是通知正文里最有用的一半。写入口用 coalesce 保留旧值。
 *
 * 故意不在 `src/db/reset.ts` 的 `RESET_TABLES` 里（与 `blob_index` 同一个理由：没有外键、
 * 存的是 ssh 镜像里真实提交的状态，重建要重跑一次夜间同步）。泄漏由用例自己收口：
 * `tests/mirror-health.test.ts` 用 `fixture-` 前缀的仓名，跑完删掉自己那几行。
 */
export const mirrorHealth = pgTable('mirror_health', {
  /** 配置里的仓名（`app_settings.code.mirror.repos` 的 `id`），一仓一行。 */
  repo: text('repo').primaryKey(),
  /** 上一次读到的 HEAD 完整 sha；一次都没读到过时是 null。 */
  headSha: text('head_sha'),
  /** 那个提交的**提交时间**（不是检查时刻）。 */
  headDate: timestamp('head_date', { withTimezone: true }),
  /** 这一轮检查的时刻（每次覆盖）：它变而 `head_date` 不变 = 跑过了但代码没前进。 */
  checkedAt: timestamp('checked_at', { withTimezone: true }).notNull().defaultNow(),
  /** 这一轮成不成：读 HEAD 失败 / 仓是空仓 / 索引同步失败，都是 false。 */
  ok: boolean('ok').notNull(),
  /** `ok = false` 时的一句中文原因（直接进通知正文）。 */
  error: text('error'),
});

/**
 * 每个镜像仓**接入时**的覆盖率快照（迁移 0033）。批量接入写，读侧只读。
 *
 * 「这个仓接进来了」有两层意思：服务器上有 bare 镜像（`git ls-tree` 能列文件），
 * 与那些文件**真的进了索引**（symbols / imports / pages / outline 都抽出来了）。
 * 两层之间会断，而断开时镜像「同步成功」、`mirror_health` 一片绿、材料上写着
 * 「没找到相关代码」——所以每仓落一行，把「树里多少文件 / 索引吃进多少 / 出几张页面」
 * 摆在一起，让「仓里没代码」与「解析器没认出它」这两种坏法可分辨。
 *
 * 与 `mirror_health` 分开的理由是**写入节奏**：那张是每晚覆盖的心跳，这里是接入时的
 * 基线快照（139 个仓接一次），合成一张会让「昨晚跑过了」把基线刷掉。
 *
 * 故意不在 `src/db/reset.ts` 的 `RESET_TABLES` 里（与 `blob_index` / `mirror_health`
 * 同一个理由：没有外键、存的是镜像里真实提交的状态，重建要重跑一次批量接入）。
 * 用例用 `fixture-` 前缀的仓名，跑完删掉自己那几行。
 */
export const repoCoverage = pgTable('repo_coverage', {
  /** 仓名（`config/repos.txt` 的仓名 = `code.mirror.repos` 的 `id`），一仓一行。 */
  repo: text('repo').primaryKey(),
  /** 测量时镜像 HEAD 的完整 sha；续跑的判据（同 sha 且 ok 就不重测）。 */
  headSha: text('head_sha'),
  /** 那个提交的**提交时间**（不是测量时刻）。 */
  headDate: timestamp('head_date', { withTimezone: true }),
  /** HEAD 树里的文件数（去噪音后）。 */
  filesTotal: integer('files_total').notNull().default(0),
  /** 索引里有内容的文件数——**结果**，不是「可索引文件数」那个上限。 */
  filesIndexed: integer('files_indexed').notNull().default(0),
  /**
   * 因为「生成代码」（`Code generated … DO NOT EDIT.`）被跳过的文件数（迁移 0034）。
   *
   * 与 `filesIndexed` 之和 ≈ `filesTotal`：两者的差原本只能解释成「索引看不见」，
   * 而 Go 仓里最大的一块差是**正当跳过**（GoFrame 的 model / dao）。少了这一列，
   * 覆盖率表会把 231 个生成文件写成解析器的锅。
   */
  filesSkippedGenerated: integer('files_skipped_generated').notNull().default(0),
  /** 页面清单条数（`pages.json` + 目录约定）。 */
  pages: integer('pages').notNull().default(0),
  /** 有结构轮廓的文件数（`.vue` template / `.tsx` JSX / `.ts` 导出符号）。 */
  outlineFiles: integer('outline_files').notNull().default(0),
  /** 仓内 import 边数。 */
  imports: integer('imports').notNull().default(0),
  /** 这一轮成不成。 */
  ok: boolean('ok').notNull(),
  /** `ok = false` 时的一句中文原因。 */
  error: text('error'),
  /** 本轮测量时刻（每次覆盖）；它变而 `head_sha` 不变 = 重测了同一个提交。 */
  measuredAt: timestamp('measured_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 一次合并 = 一个功能落地。
 *
 * 粒度故意不是「一次提交」：一条特性分支里会有十几次提交（`fix: 改个字母` 也算），
 * 只有它最后合并进主干的那一刻，文件清单才是这个功能的完整位置。
 */
export const commitHistory = pgTable('commit_history', {
  repo: text('repo').notNull(),
  commitSha: text('commit_sha').notNull(),
  mergedAt: timestamp('merged_at', { withTimezone: true }).notNull(),
  /** `feat-userEquity-fjd` 里的 `userEquity` 是唯一白给的中英对照线索。 */
  branch: text('branch'),
  /** 该分支全部非合并提交信息，用「 / 」拼接。 */
  message: text('message').notNull(),
  /** 该次合并动过的源码文件。 */
  files: jsonb('files').notNull(),
}, (t) => ({
  pk: primaryKey({ name: 'commit_history_repo_sha_pk', columns: [t.repo, t.commitSha] }),
  at: index('commit_history_merged_at').on(t.mergedAt),
}));

/**
 * 每次定位的账。第一版不设门槛，只记账——攒够 30 条人工案例再定线。
 *
 * `outcome` 三值：`none`（一个都没找到）/ `low`（找到候选但不确定）/ `absent`（代码没读到）。
 * 三值不能合并成一个布尔：`absent` 是「我们没看」，`none` 是「我们看了但没有」。
 */
export const locateRuns = pgTable('locate_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  requirementId: uuid('requirement_id'),
  stage: text('stage').notNull(),
  outcome: text('outcome').notNull(),
  candidates: integer('candidates').notNull(),
  hit: boolean('hit'),
  /**
   * 一轮一案的分仓明细：`{"repos":{"123pan-pc":{"kind":"absent","why":"…"},"123pan-uni-app":{"kind":"none"}}}`。
   *
   * 为什么必须落库（2026-11-07 修复二波，推翻「一轮一行、不留细节」）：走查一轮要判两个仓，
   * 一行只有 `outcome` 一个词，于是「一仓读不到 + 一仓有候选」被记成 `low`——**盲仓在准确率
   * 分母里彻底消失**，将来算准确率会拿半盲的样本当全见样本用。`why` 里虽然按仓拼了原因，
   * 但那是给人看的一句话，句子不进库，读回来就没了。
   *
   * 怎么用它剔除盲样本：`detail->'repos'` 里出现任一 `absent` 即为半盲，
   * `where not exists (select 1 from jsonb_each(detail->'repos') e where e.value->>'kind' = 'absent')`
   * 就是「全见的样本」。`detail` 为 null 的行（评审那一轮）没有分仓信息，不能按这条筛。
   *
   * `outcome` **不因此改变含义**：它仍然是「材料上那句话怎么说的」（`absent` / `none` / `low`），
   * 分仓明细只回答「这句话背后两个仓各是什么状态」。
   */
  detail: jsonb('detail'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ at: index('locate_runs_created_at').on(t.createdAt) }));

/**
 * 外部表格同步台账（2026-11-10）。
 *
 * 一条需求一个目标一行：`state='pending'` 是「该写了还没写」，`ok` 是「写成了或表里已经
 * 有这一条」，`failed` 是「写失败、下次再来」。扫的人是 `scripts/sheet-sync.ts`。
 *
 * 为什么不在 `review_pass` 的事务里直接 append：那一次调用要 spawn `wecom-cli`，
 * 失败率落在网络与授权上，而状态迁移不该被外部系统的可用性绑住（见 0039 的注释）。
 *
 * `row_values` 存的是**真正追加进表的那 11 格**，不是需求的快照：失败时它能回答
 * 「当时准备写什么」，成功之后它就是那张表里那一行的唯一留底（表格在别人手里，
 * 我们改不了它的历史）。
 */
export const sheetSync = pgTable('sheet_sync', {
  id: uuid('id').primaryKey().defaultRandom(),
  requirementId: uuid('requirement_id').notNull().references(() => requirements.id, { onDelete: 'cascade' }),
  /** 目前只有 `queue-sheet`。多一个目标就多一个值，不建新表。 */
  target: text('target').notNull(),
  /** pending / ok / failed。 */
  state: text('state').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  appendedAt: timestamp('appended_at', { withTimezone: true }),
  /** 按列顺序的那一行（jsonb 数组）。 */
  rowValues: jsonb('row_values'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ unique: uniqueIndex('sheet_sync_requirement_target_key').on(t.requirementId, t.target) }));

/**
 * 群播报台账（2026-11-10）：状态变动播报与版本每日进展。
 *
 * 与 `notifyDeliveries` 分开的理由写在 0040 的注释里：那张表是「一条消息 → 一个人」，
 * 这张是「一条消息 → 一个群」。`(kind, ref)` 唯一，ref 是 `evt:<seq>` 或 `daily:<YYYY-MM-DD>`——重跑与失败重试都靠它去重。
 */
export const groupPosts = pgTable('group_posts', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** `events` | `daily`。 */
  kind: text('kind').notNull(),
  ref: text('ref').notNull(),
  /** 发出去（或准备发）的那段 markdown，留底用于排查。 */
  content: text('content').notNull(),
  /** pending / sent / failed。 */
  status: text('status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  error: text('error'),
  postedAt: timestamp('posted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({ unique: uniqueIndex('group_posts_kind_ref_key').on(t.kind, t.ref) }));
