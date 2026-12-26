import Link from 'next/link';

import { AppError } from '../../src/core/errors';
import { isAdmin } from '../../src/core/auth/roles';
import { currentMemberRow } from '../../src/core/read/member';
import { listPendingBatches, readLibraryView, type LibraryView } from '../../mcp/ui-library';
import { Shell } from '../components/Shell';
import { requireSession, withSession } from '../session-guard';
import { LibraryGallery } from './LibraryGallery';
import { PendingReview } from './PendingReview';
import './ui-library.css';

export const dynamic = 'force-dynamic';

/**
 * 底图库（`/ui-library`）：全端现网底图画廊 + 发版待确认审核台。
 *
 * 两个视图住在 URL 里：`?tab=pending` 是审核台（私信里的一键链接就指这里），其余是画廊。
 * 画廊内的筛选 / 搜索 / 打开详情由客户端组件就地完成，并同步回 `?end=&q=&scene=`，
 * 所以 MCP 返回的 `gallery_url`（`/ui-library?scene=<id>`）打开就是那一张。
 */
type Params = {
  tab?: string | string[];
  end?: string | string[];
  q?: string | string[];
  scene?: string | string[];
  view?: string | string[];
};

const one = (value: string | string[] | undefined): string => (typeof value === 'string' ? value : '');

function libraryOrNull(): LibraryView | null {
  try {
    return readLibraryView();
  } catch (error) {
    if (error instanceof AppError) return null;
    throw error;
  }
}

export default async function UiLibraryPage({ searchParams }: { searchParams: Promise<Params> }) {
  await requireSession();
  const params = await searchParams;
  const tab = one(params.tab) === 'pending' ? 'pending' : 'library';
  const actor = await withSession(() => currentMemberRow());
  const batches = listPendingBatches();
  const waiting = batches.filter((batch) => batch.state === 'pending').length;
  const library = tab === 'library' ? libraryOrNull() : null;

  return (
    <Shell>
      <main className="view pad ulpage">
        <div className="ulbar">
          <h2>底图库</h2>
          <nav className="ultabs" aria-label="视图">
            <Link href="/ui-library" aria-current={tab === 'library' ? 'page' : undefined}>全端底图</Link>
            <Link href="/ui-library?tab=pending" aria-current={tab === 'pending' ? 'page' : undefined}>
              发版待确认
              {waiting > 0 && <span className="ulcount">{waiting}</span>}
            </Link>
          </nav>
        </div>

        {tab === 'library' && library === null && (
          <p className="ulempty">底图库目录不可用</p>
        )}
        {tab === 'library' && library !== null && (
          <LibraryGallery
            scenes={library.scenes}
            templates={library.templates}
            ends={library.ends}
            initial={{
              end: one(params.end),
              q: one(params.q),
              scene: one(params.scene),
              view: one(params.view) === 'tips' ? 'tips' : 'pages',
            }}
          />
        )}
        {tab === 'pending' && <PendingReview batches={batches} canDecide={isAdmin(actor)} />}
      </main>
    </Shell>
  );
}
