'use client';

import { useState, useTransition, type ClipboardEvent } from 'react';
import {
  loadConfigItemsAction, setConfigModeAction, uploadConfigScreenshotAction, verifyConfigItemsAction,
} from '../actions';
import type { Detail } from '../../src/core/read/detail';
import type { ConfigSheetItem } from '../../src/core/sheet/config-sheet';

type Props = {
  id: string;
  info: Pick<Detail['info'], 'configCheck' | 'configCheckLabel' | 'configSheetUrl'>;
  canEdit: boolean;
};

export function ConfigCheckRow({ id, info, canEdit }: Props) {
  const [items, setItems] = useState<ConfigSheetItem[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, start] = useTransition();

  function act(task: () => Promise<void>) {
    start(async () => {
      setError('');
      setMessage('');
      try {
        await task();
      } catch {
        setError('请求失败，请刷新后重试');
      }
    });
  }

  function load(refresh: boolean) {
    act(async () => {
      setSelected([]);
      setItems(null);
      const result = await loadConfigItemsAction(id, refresh);
      if (result.ok) setItems(result.items);
      else setError('读取配置总表失败：' + result.message);
    });
  }

  function setMode(mode: 'none' | 'pending') {
    act(async () => {
      const result = await setConfigModeAction(id, mode);
      if (!result.ok) return setError(result.message);
      setItems(null);
      setSelected([]);
    });
  }

  function verify() {
    act(async () => {
      const result = await verifyConfigItemsAction(id, selected);
      if (!result.ok) return setError(result.message);
      setSelected([]);
      setItems(result.allPassed ? null : result.remainingItems);
      if (!result.allPassed) {
        setMessage(`已通过 ${result.totalCount - result.remainingItems.length} 项，剩余 ${result.remainingItems.length} 项待核对`);
      }
    });
  }

  function uploadScreenshot(recordId: string, file: File | null | undefined) {
    if (!file) return;
    act(async () => {
      const form = new FormData();
      form.set('requirementId', id);
      form.set('recordId', recordId);
      form.set('file', file, file.name || 'screenshot.png');
      const result = await uploadConfigScreenshotAction(form);
      if (!result.ok) return setError(result.message);
      setItems(prev => prev?.map(item => (
        item.recordId === recordId ? { ...item, screenshots: result.screenshots } : item
      )) ?? prev);
      setMessage(`已上传自检截图「${result.image.title}」，当前共 ${result.screenshotCount} 张`);
    });
  }

  function onPasteScreenshot(recordId: string, event: ClipboardEvent<HTMLDivElement>) {
    const imageItem = Array.from(event.clipboardData?.items ?? [])
      .find(item => item.kind === 'file' && item.type.startsWith('image/'));
    if (!imageItem) return;
    event.preventDefault();
    const raw = imageItem.getAsFile();
    if (!raw) return;
    const ext = raw.type === 'image/jpeg' ? '.jpg' : raw.type === 'image/webp' ? '.webp' : '.png';
    const named = raw.name ? raw : new File([raw], `paste-${Date.now()}${ext}`, { type: raw.type || 'image/png' });
    uploadScreenshot(recordId, named);
  }

  const hasPending = items?.some(item => !item.passed);

  return <>
    <dt className="full">业务配置</dt>
    <dd className="full" aria-busy={busy}>
      <div className="chips">
        <span>{info.configCheckLabel}</span>
        <a className="att" href={info.configSheetUrl} target="_blank" rel="noreferrer">配置总表</a>
        {canEdit && <>
          <button className="owner-pick" disabled={busy || info.configCheck === 'none'} onClick={() => setMode('none')}>无配置</button>
          <button className="owner-pick" disabled={busy || info.configCheck === 'pending'} onClick={() => setMode('pending')}>待自检</button>
          {items === null && !error && <button className="owner-pick" disabled={busy} onClick={() => load(false)}>核对配置项</button>}
          {(items !== null || error) && <button className="owner-pick" disabled={busy} onClick={() => load(true)}>刷新</button>}
        </>}
      </div>
      {canEdit && <>
        {message && <p className="hintline" role="status">{message}</p>}
        {error && <p className="gen-err" role="alert">{error}</p>}
        {items?.length === 0 && <p className="hintline" role="status">配置总表未找到本需求的配置项</p>}
        {items && items.length > 0 && <>
          {items.map(item => (
            <div key={item.recordId} tabIndex={0} onPaste={event => onPasteScreenshot(item.recordId, event)}>
              <label>
                <input type="checkbox" checked={selected.includes(item.recordId)}
                  disabled={busy || (item.passed && (info.configCheck === 'passed' || hasPending))}
                  onChange={event => setSelected(event.target.checked
                    ? [...selected, item.recordId] : selected.filter(id => id !== item.recordId))} />
                {item.item || '未命名'} · {item.passed ? '已通过' : '待核对'}
              </label>
              <div className="hintline">适用端　{item.platforms.join('、') || '—'}</div>
              <div className="hintline">配置位置　{item.location || '—'}</div>
              <div className="desc">配置内容　{item.content || '—'}</div>
              <div className="chips">
                <span className="hintline">
                  自检截图　{item.screenshots.length > 0 ? `已传 ${item.screenshots.length} 张` : '未上传'}
                </span>
                {item.screenshots.map((shot, idx) => (
                  <a key={shot.id || idx} className="att" href={shot.image_url} target="_blank" rel="noreferrer">
                    图{idx + 1}
                  </a>
                ))}
                <label className="owner-pick">
                  传截图
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    disabled={busy}
                    hidden
                    onChange={event => {
                      const file = event.target.files?.[0];
                      event.target.value = '';
                      uploadScreenshot(item.recordId, file);
                    }}
                  />
                </label>
              </div>
            </div>
          ))}
          <button className="btn sm" disabled={busy || !selected.length} onClick={verify}>确认通过</button>
        </>}
      </>}
    </dd>
  </>;
}
