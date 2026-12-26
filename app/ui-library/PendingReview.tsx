'use client';

import { useActionState } from 'react';

import type { PendingBatch, PendingBoard } from '../../mcp/ui-library';
import { confirmPendingAction, ignorePendingAction, type PendingResult } from './actions';

/**
 * 发版待确认：每个批次一块，逐张画板并排「旧图 / 差异 / 新图」。
 *
 * 只有超管看得到「确认换新 / 忽略本次」（服务端动作里再判一次）。处理过的批次留在
 * 列表里、按钮换成一行结论，方便回看是谁在什么时候点的。
 */

const asset = (batchId: string, rel: string): string =>
  `/ui-library/assets/pending/${encodeURIComponent(batchId)}/${rel.split('/').map(encodeURIComponent).join('/')}`;

const STATE_LABEL: Record<PendingBatch['state'], string> = {
  pending: '待确认',
  applied: '已换新',
  ignored: '已忽略',
};

function formatTime(iso: string | null): string {
  if (iso === null) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export function PendingReview({ batches, canDecide }: { batches: PendingBatch[]; canDecide: boolean }) {
  if (batches.length === 0) return <p className="ulempty">暂无待确认的换新</p>;
  return (
    <ul className="ulbatches">
      {batches.map((batch) => <BatchItem key={batch.id} batch={batch} canDecide={canDecide} />)}
    </ul>
  );
}

function Shot({ batchId, rel, label }: { batchId: string; rel: string | null; label: string }) {
  return (
    <figure>
      <figcaption>{label}</figcaption>
      {rel !== null
        ? (
          <a href={asset(batchId, rel)} target="_blank" rel="noreferrer">
            <img src={asset(batchId, rel)} alt={label} loading="lazy" decoding="async" />
          </a>
        )
        : <span className="ulnoimg">缺图</span>}
    </figure>
  );
}

function BoardRow({ batchId, board }: { batchId: string; board: PendingBoard }) {
  return (
    <li className="ulboard">
      <div className="ulboardhead">
        <b>{board.name}</b>
        <code>{board.sceneId}</code>
        {board.changedPixels !== null && (
          <span className="ulpx">
            {board.changedPixels.toLocaleString('zh-CN')} 像素 · {board.ratioPct?.toFixed(2) ?? '0.00'}%
          </span>
        )}
        {board.candidateHtml !== null && (
          <a className="btn sm ghost" href={asset(batchId, board.candidateHtml)} target="_blank" rel="noreferrer">新版页面</a>
        )}
      </div>
      <div className="ulcompare">
        <Shot batchId={batchId} rel={board.before} label="旧图" />
        <Shot batchId={batchId} rel={board.diff} label="差异" />
        <Shot batchId={batchId} rel={board.after} label="新图" />
      </div>
    </li>
  );
}

function BatchItem({ batch, canDecide }: { batch: PendingBatch; canDecide: boolean }) {
  const [confirmState, confirm, confirming] = useActionState<PendingResult | null, FormData>(confirmPendingAction, null);
  const [ignoreState, ignore, ignoring] = useActionState<PendingResult | null, FormData>(ignorePendingAction, null);
  const result = confirmState ?? ignoreState;
  const busy = confirming || ignoring;

  return (
    <li className="ulbatch" data-state={batch.state}>
      <header className="ulbatchhead">
        <div>
          <div className="ulbatchid">
            <b>{batch.id}</b>
            <span className={`chip st-${batch.state}`}>{STATE_LABEL[batch.state]}</span>
          </div>
          <div className="ulrepos">
            <span>{formatTime(batch.createdAt)}</span>
            {batch.repos.map((repo) => (
              <span key={repo.name}><code>{repo.name}</code> {repo.base} → {repo.head}</span>
            ))}
            <span>{batch.boards.length} 张画板</span>
          </div>
        </div>
        <div className="ulactions">
          {batch.figmaBundle !== null && (
            <a className="btn sm" href={asset(batch.id, batch.figmaBundle)} download>下载 Figma 包</a>
          )}
          {batch.state === 'pending' && canDecide && (
            <>
              <form action={ignore}>
                <input type="hidden" name="batchId" value={batch.id} />
                <button type="submit" className="btn sm" disabled={busy}>忽略本次</button>
              </form>
              <form action={confirm}>
                <input type="hidden" name="batchId" value={batch.id} />
                <button type="submit" className="btn sm primary" disabled={busy}>
                  {confirming ? '换新中' : '确认换新'}
                </button>
              </form>
            </>
          )}
        </div>
      </header>
      {batch.state !== 'pending' && batch.decidedBy !== null && (
        <p className="uldecided">{batch.decidedBy} · {formatTime(batch.decidedAt)} · {STATE_LABEL[batch.state]}</p>
      )}
      {result !== null && (
        <p className={result.ok ? 'ulresult ok' : 'ulresult no'} role="status">{result.message}</p>
      )}
      <ul className="ulboards">
        {batch.boards.map((board) => (
          <BoardRow key={`${board.sceneId}-${board.kind}`} batchId={batch.id} board={board} />
        ))}
      </ul>
    </li>
  );
}
