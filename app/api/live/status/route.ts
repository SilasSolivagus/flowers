import { NextResponse } from 'next/server';

import { db } from '../../../../src/db/client';
import { activeSessionMember } from '../../../../src/core/read/member';
import { notifyView, type NotifyView } from '../../../../src/core/read/notify';
import { listRunningJobs, type JobProgress } from '../../../../src/core/read/progress';

/**
 * 浏览器端实时状态的轻量只读接口（进度卡 + 通知铃铛）。
 *
 * 为什么从 Server Action (`POST /`) 拆成独立 `GET` 接口：
 * 1. 彻底与页面路由、登录 307 重定向、Server Action ID 解耦，会话过期直接返 401；
 * 2. 支持 `?only=jobs` / `?only=notices` 按需查询，空闲期零冗余库查询。
 */
export const dynamic = 'force-dynamic';

const NO_STORE = { 'cache-control': 'no-store' };

export type LiveStatusPayload = {
  jobs?: JobProgress[];
  notices?: NotifyView;
};

export async function GET(request: Request): Promise<Response> {
  const member = await activeSessionMember();
  if (member === null) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });
  }

  const only = new URL(request.url).searchParams.get('only');

  if (only === 'jobs') {
    const jobs = await listRunningJobs();
    return NextResponse.json({ jobs } satisfies LiveStatusPayload, { headers: NO_STORE });
  }

  if (only === 'notices') {
    const notices = await notifyView(db, member);
    return NextResponse.json({ notices } satisfies LiveStatusPayload, { headers: NO_STORE });
  }

  const [jobs, notices] = await Promise.all([
    listRunningJobs(),
    notifyView(db, member),
  ]);
  return NextResponse.json({ jobs, notices } satisfies LiveStatusPayload, { headers: NO_STORE });
}
