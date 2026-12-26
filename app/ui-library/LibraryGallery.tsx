'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { LibraryScene, LibraryTemplate } from '../../mcp/ui-library';

/**
 * 画廊：端筛选 + 关键词 + 页面 / 提示两组 + 详情抽屉。
 *
 * 182 个场景与 36 个提示模板一次随页面下发，筛选在本地做（敲一个键不往返服务端）；
 * 状态写回地址栏（`replaceState`，不触发 RSC 重取），刷新、分享、MCP 的 `gallery_url`
 * 都能回到同一个视图。
 */

type View = 'pages' | 'tips';

const END_GROUP: Record<string, string> = {
  desktop: 'DESK',
  'mobile-h5': 'MOB',
  'app-native': 'MOB',
  miniapp: 'MP',
  admin: 'MGR',
  sites: 'DESK',
  tv: 'TV',
};

const asset = (rel: string): string => `/ui-library/assets/${rel.split('/').map(encodeURIComponent).join('/')}`;

function hit(query: string, values: Array<string | null>): boolean {
  if (query === '') return true;
  return values.some((value) => value !== null && value.toLowerCase().includes(query));
}

export function LibraryGallery({
  scenes,
  templates,
  ends,
  initial,
}: {
  scenes: LibraryScene[];
  templates: LibraryTemplate[];
  ends: Array<{ id: string; label: string; count: number }>;
  initial: { end: string; q: string; scene: string; view: View };
}) {
  const validEnd = (value: string) => (ends.some((end) => end.id === value) ? value : '');
  const [end, setEnd] = useState(validEnd(initial.end));
  const [q, setQ] = useState(initial.q);
  const [view, setView] = useState<View>(initial.view);
  const [openId, setOpenId] = useState(scenes.some((scene) => scene.id === initial.scene) ? initial.scene : '');
  const endLabel = useMemo(() => new Map(ends.map((item) => [item.id, item.label])), [ends]);

  useEffect(() => {
    const url = new URL(window.location.href);
    const set = (key: string, value: string) => {
      if (value === '') url.searchParams.delete(key);
      else url.searchParams.set(key, value);
    };
    set('end', end);
    set('q', q.trim());
    set('view', view === 'tips' ? 'tips' : '');
    set('scene', openId);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}`);
  }, [end, q, view, openId]);

  const query = q.trim().toLowerCase();
  const shownScenes = useMemo(
    () => scenes.filter((scene) => (end === '' || scene.end === end)
      && hit(query, [scene.id, scene.label, scene.pageName, scene.route, ...scene.components])),
    [scenes, end, query],
  );
  const shownTemplates = useMemo(
    () => templates.filter((template) => (end === '' || template.endGroup === END_GROUP[end])
      && hit(query, [template.id, template.name, template.level, template.position, template.title,
        template.body, template.rule, ...template.buttons])),
    [templates, end, query],
  );
  const open = openId === '' ? null : scenes.find((scene) => scene.id === openId) ?? null;
  const total = view === 'pages' ? scenes.length : templates.length;
  const shown = view === 'pages' ? shownScenes.length : shownTemplates.length;

  return (
    <>
      <div className="ulfilter">
        <input
          type="search"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          placeholder="搜页面、按钮或编号"
          aria-label="搜索底图"
        />
        <div className="ulseg" role="group" aria-label="类型">
          <button type="button" aria-pressed={view === 'pages'} onClick={() => setView('pages')}>页面</button>
          <button type="button" aria-pressed={view === 'tips'} onClick={() => setView('tips')}>提示</button>
        </div>
        <span className="ulnum">{shown === total ? `${total} 项` : `${shown} / ${total}`}</span>
      </div>
      <div className="ulends" role="group" aria-label="端">
        <button type="button" aria-pressed={end === ''} onClick={() => setEnd('')}>
          全部<span>{scenes.length}</span>
        </button>
        {ends.map((item) => (
          <button key={item.id} type="button" aria-pressed={end === item.id} onClick={() => setEnd(item.id)}>
            {item.label}<span>{item.count}</span>
          </button>
        ))}
      </div>

      {view === 'pages' && shownScenes.length === 0 && <p className="ulempty">没有匹配的页面</p>}
      {view === 'pages' && shownScenes.length > 0 && (
        <ul className="ulgrid">
          {shownScenes.map((scene) => (
            <li key={scene.id}>
              <button type="button" className="ulcard" onClick={() => setOpenId(scene.id)}>
                <span className={scene.end === 'tv' || scene.width > scene.height ? 'ulthumb' : 'ulthumb tall'}>
                  {scene.contextPng !== null
                    ? <img src={asset(scene.contextPng)} alt="" loading="lazy" decoding="async" />
                    : <span className="ulnoimg">缺图</span>}
                </span>
                <span className="ulmeta">
                  <b>{scene.label}</b>
                  <span>{endLabel.get(scene.end) ?? scene.end}{scene.isModal ? ' · 弹窗' : ''}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {view === 'tips' && shownTemplates.length === 0 && <p className="ulempty">没有匹配的提示</p>}
      {view === 'tips' && shownTemplates.length > 0 && (
        <ul className="ultips">
          {shownTemplates.map((template) => (
            <li key={template.id} className="ultip">
              <div className="ultiphead">
                <span className={`chip tier-${template.tier.toLowerCase()}`}>{template.tier}</span>
                <span className="chip">{template.endGroupLabel}</span>
                <code>{template.id}</code>
              </div>
              <b>{template.name}</b>
              <div className="ulsample" data-tone={template.tone}>
                {template.title !== '' && <strong>{template.title}</strong>}
                <span>{template.body}</span>
                {template.buttons.length > 0 && (
                  <span className="ulbtns">
                    {template.buttons.map((label) => <span key={label}>{label}</span>)}
                  </span>
                )}
              </div>
              <dl>
                <dt>位置</dt><dd>{template.position}</dd>
                <dt>规则</dt><dd>{template.rule}</dd>
              </dl>
            </li>
          ))}
        </ul>
      )}

      <SceneDrawer scene={open} endLabel={open ? endLabel.get(open.end) ?? open.end : ''} onClose={() => setOpenId('')} />
    </>
  );
}

function SceneDrawer({ scene, endLabel, onClose }: { scene: LibraryScene | null; endLabel: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const on = scene !== null;

  useEffect(() => {
    if (!on) return undefined;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [on, onClose]);

  useEffect(() => setCopied(false), [scene?.id]);

  const copy = useCallback(async () => {
    if (scene === null) return;
    try {
      await navigator.clipboard.writeText(scene.id);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }, [scene]);

  const html = scene?.isModal ? scene.cardHtml ?? scene.contextHtml : scene?.contextHtml ?? null;
  return (
    <>
      <div className={on ? 'scrim on' : 'scrim'} onClick={onClose} aria-hidden="true" />
      <aside className={on ? 'drawer on uldrawer' : 'drawer uldrawer'} aria-hidden={!on} aria-label="底图详情">
        {scene !== null && (
          <>
            <header className="dh">
              <div className="k">{scene.id}</div>
              <h2>{scene.label}</h2>
              <div className="row">
                <span className="chip">{endLabel}</span>
                {scene.pageName !== '' && <span className="chip">{scene.pageName}</span>}
                <span className="chip">{scene.width} × {scene.height}</span>
              </div>
              <button ref={closeRef} type="button" className="x" onClick={onClose} aria-label="关闭">关闭</button>
            </header>
            <div className="ulbody">
              {scene.contextPng !== null && (
                <a href={asset(scene.contextPng)} target="_blank" rel="noreferrer" className="ulshot">
                  <img src={asset(scene.contextPng)} alt={`${scene.label} 整屏`} />
                </a>
              )}
              {scene.cardPng !== null && (
                <a href={asset(scene.cardPng)} target="_blank" rel="noreferrer" className="ulshot card">
                  <img src={asset(scene.cardPng)} alt={`${scene.label} 弹窗`} />
                </a>
              )}
              {scene.components.length > 0 && (
                <section className="ulparts">
                  <h3>页面元素</h3>
                  <ul>{scene.components.map((name, index) => <li key={`${name}-${index}`}>{name}</li>)}</ul>
                </section>
              )}
            </div>
            <footer className="db">
              <button type="button" className="btn sm" onClick={copy}>{copied ? '已复制' : '复制 ID'}</button>
              {scene.contextPng !== null && (
                <a className="btn sm" href={asset(scene.contextPng)} download={`${scene.id}@2x.png`}>下载 2x</a>
              )}
              {html !== null && (
                <a className="btn sm primary sp" href={asset(html)} target="_blank" rel="noreferrer">打开原尺寸</a>
              )}
            </footer>
          </>
        )}
      </aside>
    </>
  );
}
