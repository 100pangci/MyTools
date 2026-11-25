// ==UserScript==
// @name         百度网盘：文件哈希查看器
// @namespace    local.baidu-file-hash-viewer
// @version      1.0.0
// @description  无需下载，查看并复制云端文件的 MD5、精确大小、文件 ID；保留混淆原值，支持筛选、MD5 比对与清单导出。
// @match        https://pan.baidu.com/*
// @match        https://yun.baidu.com/*
// @run-at       document-start
// @grant        none
// @sandbox      raw
// @inject-into  page
// @noframes
// @license      MIT
// ==/UserScript==

/*
 * 安装：油猴 → 添加新脚本 → 全选替换为本文件 → 保存 → 刷新百度网盘。
 * 页面右下角“文件哈希”打开面板。切换目录时自动更新；也可点击“读取当前目录”。
 * 只读取同站点的文件列表/元信息，不读取 Cookie、不下载文件正文、不修改网盘文件。
 * 还原结果使用已知的 32 位混淆规则，属于候选 MD5，不是重新计算的内容哈希。
 */

(() => {
    'use strict';
    if (window.top !== window.self || window.__baiduFileHashViewer100) return;
    window.__baiduFileHashViewer100 = true;

    const originalFetch = window.fetch && window.fetch.bind(window);
    const xhrContexts = new WeakMap();
    const records = new Map();
    const selected = new Set();
    const state = {
        route: location.href, epoch: 0, generation: 0, serial: 0,
        scope: '', dir: null, source: '', filter: '', compare: '',
        includeDirs: false, open: false, busy: false, message: '',
        loaded: false, renderQueued: false, loadSerial: 0
    };
    let ui;

    // Quote unsafe JSON integers BEFORE JSON.parse, preserving exact file IDs.
    function parseJSON(text) {
        return JSON.parse(String(text).replace(
            /"(?:\\.|[^"\\])*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
            (token, number) => number && /^-?\d+$/.test(number) && !Number.isSafeInteger(Number(number))
            ? JSON.stringify(number) : token
        ));
    }

    function hashInfo(value) {
        const raw = typeof value === 'string' ? value.trim() : '';
        const lower = raw.toLowerCase();
        if (/^[0-9a-f]{32}$/.test(lower)) {
            return { raw, md5: lower, kind: 'recorded', label: '云端记录' };
        }
        if (/^[0-9a-f]{9}[g-v][0-9a-f]{22}$/.test(lower)) {
            // Restore position 9, undo position XOR, then swap the two pairs of 8-character blocks.
            const chars = lower.split('');
            chars[9] = (chars[9].charCodeAt(0) - 103).toString(16);
            const unmasked = chars.map((c, i) => (parseInt(c, 16) ^ (i & 15)).toString(16)).join('');
            const md5 = unmasked.slice(8, 16) + unmasked.slice(0, 8) + unmasked.slice(24, 32) + unmasked.slice(16, 24);
            return { raw, md5, kind: 'restored', label: '已还原 · 待验证' };
        }
        return { raw, md5: '', kind: raw ? 'unknown' : 'missing', label: raw ? '未知格式，保留原值' : '未提供 MD5' };
    }

    function preciseInteger(value) {
        if (typeof value === 'string' && /^\d+$/.test(value)) return value;
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
        return '';
    }

    function normalize(file) {
        if (!file || typeof file !== 'object') return null;
        const path = typeof file.path === 'string' ? file.path : '';
        const name = file.server_filename || file.filename || file.name || path.split('/').pop();
        if (typeof name !== 'string' || !name) return null;
        const idValue = file.fs_id ?? file.fsid;
        const fsid = preciseInteger(idValue);
        if (!path && !fsid) return null;
        const isdir = file.isdir === true || Number(file.isdir) === 1;
        return {
            key: path ? 'path:' + path : 'id:' + fsid,
            name, path, fsid, idUncertain: typeof idValue === 'number' && !Number.isSafeInteger(idValue),
            size: preciseInteger(file.size), isdir,
            mtime: file.server_mtime ?? file.local_mtime ?? null,
            hash: isdir ? hashInfo('') : hashInfo(file.md5)
        };
    }

    function syncRoute() {
        if (state.route === location.href) return;
        state.route = location.href;
        state.epoch++;
        state.generation++;
        state.loadSerial++;
        state.scope = ''; state.dir = null; state.source = ''; state.loaded = false;
        state.busy = false; state.message = '';
        records.clear(); selected.clear();
        queueRender();
    }

    function metadataURL(input) {
        try {
            const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
            if (url.origin !== location.origin) return null;
            return ['/api/list', '/api/filemetas', '/share/list'].includes(url.pathname) ? url : null;
        } catch (_) { return null; }
    }

    function requestContext(input, manual = false) {
        const url = metadataURL(input);
        if (!url) return null;
        syncRoute();
        const kind = url.pathname === '/api/filemetas' ? 'meta' : 'list';
        const dir = url.searchParams.get('dir') || '/';
        const routeDir = directoryFromURL();
        if (kind === 'list' && url.pathname === '/api/list' && routeDir && dir !== routeDir) return null;
        const scope = url.pathname + ':' + dir;
        const page = Number(url.searchParams.get('page') || 1);
        if (kind === 'list' && (state.scope !== scope || page === 1)) {
            state.generation++;
            state.scope = scope; state.dir = dir; state.source = url.pathname;
            state.loaded = false; state.message = '';
            records.clear(); selected.clear();
            // A site request supersedes a manual read; old manual pages must not take over.
            if (!manual) { state.loadSerial++; state.busy = false; }
            queueRender();
        }
        return { kind, epoch: state.epoch, generation: state.generation, scope, dir, serial: ++state.serial };
    }

    function consume(context, body) {
        if (!context) return;
        syncRoute();
        if (context.epoch !== state.epoch || context.generation !== state.generation) return;
        if (!body || typeof body !== 'object') return;
        if (body.errno != null && Number(body.errno) !== 0) {
            if (context.kind === 'list') { state.message = '文件列表读取失败，错误码 ' + String(body.errno); queueRender(); }
            return;
        }
        const items = context.kind === 'meta' ? body.info : body.list;
        if (!Array.isArray(items)) return;
        for (const item of items) {
            if (item && item.errno != null && Number(item.errno) !== 0) continue;
            const file = normalize(item);
            if (!file) continue;
            const previous = records.get(file.key);
            // Metadata for a selected folder must not replace the current directory's listing.
            if (context.kind === 'meta' && !previous) continue;
            if (context.kind === 'meta' && previous) {
                if (!file.hash.raw) file.hash = previous.hash;
                if (!file.size) file.size = previous.size;
                if (!file.fsid) file.fsid = previous.fsid;
            }
            records.set(file.key, file);
        }
        if (context.kind === 'list') state.loaded = true;
        queueRender();
    }

    // Observe only metadata endpoints. Keep native requests and their responses untouched.
    if (originalFetch) {
        window.fetch = function (...args) {
            const context = requestContext(args[0]);
            const result = originalFetch(...args);
            if (context) result.then(response => {
                if (!response.ok) return;
                response.clone().text().then(text => consume(context, parseJSON(text))).catch(() => {});
            }).catch(() => {});
            return result;
        };
    }
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (...args) {
        xhrContexts.set(this, { input: args[1], context: null });
        return Reflect.apply(originalOpen, this, args);
    };
    XMLHttpRequest.prototype.send = function (...args) {
        const entry = xhrContexts.get(this);
        if (entry) {
            entry.context = requestContext(entry.input);
            if (entry.context) {
                const context = entry.context;
                this.addEventListener('load', () => {
                    if (this.status < 200 || this.status >= 300) return;
                    try {
                        const body = this.responseType === 'json' ? this.response : parseJSON(this.responseText);
                        consume(context, body);
                    } catch (_) { /* A failed observation must never break the page. */ }
                }, { once: true });
            }
        }
        return Reflect.apply(originalSend, this, args);
    };

    function directoryFromURL() {
        const parts = [location.hash.includes('?') ? location.hash.split('?').slice(1).join('?') : '', location.search];
        for (const part of parts) {
            const params = new URLSearchParams(part);
            const path = params.get('path') ?? params.get('dir');
            if (path && path.startsWith('/')) return path;
        }
        return null;
    }

    function currentDir() {
        return directoryFromURL() || state.dir || '/';
    }

    function isSharePage() {
        return /^\/(?:s\/|share(?:\/|$))/.test(location.pathname);
    }

    async function loadDirectory() {
        syncRoute();
        if (state.busy) return;
        if (isSharePage() || state.source === '/share/list') {
            notice('分享页会自动读取列表；请在网页切换目录，或刷新页面后再查看。');
            return;
        }
        if (/^\/aipan\//.test(location.pathname)) {
            notice('请进入百度网盘的文件目录，再查看文件哈希。');
            return;
        }
        if (!originalFetch) { notice('当前浏览器不支持读取目录，请刷新页面。'); return; }
        const dir = currentDir();
        const operation = ++state.loadSerial;
        const epoch = state.epoch;
        state.busy = true; state.message = '正在读取目录…'; queueRender();
        try {
            const limit = 1000;
            let expectedGeneration = null;
            const signatures = new Set();
            for (let page = 1; page <= 100; page++) {
                if (operation !== state.loadSerial || epoch !== state.epoch) return;
                const url = new URL('/api/list', location.origin);
                url.search = new URLSearchParams({ clienttype: '0', app_id: '250528', web: '1', order: 'name', desc: '0', dir, num: String(limit), page: String(page) }).toString();
                const context = requestContext(url, true);
                if (expectedGeneration === null) expectedGeneration = context.generation;
                if (context.generation !== expectedGeneration) return;
                const response = await originalFetch(url.href, { credentials: 'same-origin', cache: 'no-store' });
                if (operation !== state.loadSerial || epoch !== state.epoch || expectedGeneration !== state.generation) return;
                if (!response.ok) throw new Error('读取失败：HTTP ' + response.status);
                const body = parseJSON(await response.text());
                if (operation !== state.loadSerial || epoch !== state.epoch || expectedGeneration !== state.generation) return;
                if (Number(body.errno || 0) !== 0) throw new Error('读取失败，错误码 ' + String(body.errno) + '；请确认已登录百度网盘。');
                if (!Array.isArray(body.list)) throw new Error('接口没有返回文件列表，请刷新页面后重试。');
                const signature = body.list.map(f => String(f.fs_id ?? f.path ?? '')).join('|');
                if (body.list.length && signatures.has(signature)) throw new Error('接口重复返回同一页，已停止读取；清单可能不完整。');
                signatures.add(signature);
                consume(context, body);
                // Prefer an explicit server pagination flag; otherwise use the returned count.
                const more = body.has_more ?? body.hasmore;
                if (more != null ? ![true, 1, '1'].includes(more) : body.list.length < limit) {
                    state.message = '目录读取完成'; return;
                }
                state.message = '已读取 ' + records.size + ' 条，继续读取下一页…'; queueRender();
                if (page === 100) throw new Error('已读取 100 页，清单可能不完整。');
            }
        } catch (error) {
            if (operation === state.loadSerial && epoch === state.epoch) state.message = error.message || '目录读取失败';
        } finally {
            if (operation === state.loadSerial && epoch === state.epoch) { state.busy = false; queueRender(); }
        }
    }

    function formatSize(value) {
        if (!value) return '大小未提供';
        const bytes = Number(value);
        if (bytes < 1024) return value + ' B';
        const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
        const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
        return (bytes / 1024 ** power).toFixed(2) + ' ' + units[power];
    }

    function element(tag, text, className) {
        const node = document.createElement(tag);
        if (text != null) node.textContent = text;
        if (className) node.className = className;
        return node;
    }

    function button(label, fn, className) {
        const node = element('button', label, className);
        node.type = 'button'; node.addEventListener('click', fn); return node;
    }

    function notice(text) {
        state.message = text;
        if (ui) ui.message.textContent = text;
    }

    async function copyText(text, label = '已复制') {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
            else throw new Error('fallback');
            notice(label);
        } catch (_) {
            const active = document.activeElement;
            const area = element('textarea'); area.value = text;
            area.style.cssText = 'position:fixed;left:0;top:0;opacity:0;width:1px;height:1px;';
            document.body.append(area); area.focus(); area.select();
            const copied = document.execCommand('copy'); area.remove();
            if (active && typeof active.focus === 'function') active.focus();
            notice(copied ? label : '自动复制失败，请选中面板里的文字手动复制。');
        }
    }

    function visibleFiles() {
        const filter = state.filter.trim().toLocaleLowerCase();
        return [...records.values()].filter(f => (state.includeDirs || !f.isdir) && (!filter || (f.name + ' ' + f.path).toLocaleLowerCase().includes(filter)));
    }

    function exportFiles() {
        return selected.size ? [...records.values()].filter(f => selected.has(f.key) && !f.isdir) : visibleFiles().filter(f => !f.isdir);
    }

    function copyList() {
        const files = exportFiles();
        if (!files.length) { notice('没有可复制的文件。'); return; }
        const clean = value => String(value ?? '').replace(/[\t\r\n]/g, ' ');
        const rows = [['文件名', '路径', '字节大小', 'MD5或还原候选值', 'MD5状态', '接口原值', 'fs_id']];
        for (const f of files) rows.push([f.name, f.path, f.size, f.hash.md5, f.hash.label, f.hash.raw, f.fsid]);
        copyText(rows.map(row => row.map(clean).join('\t')).join('\n'), '已复制 ' + files.length + ' 个文件的清单');
    }

    function exportJSON() {
        const files = exportFiles();
        if (!files.length) { notice('没有可导出的文件。'); return; }
        const payload = {
            exported_at: new Date().toISOString(), directory: state.dir,
            note: '云端元信息；restored 表示按已知混淆规则还原的候选 MD5，未读取正文重新计算。字节大小和文件 ID 保存为字符串以保留精度。',
            files: files.map(f => ({ name: f.name, path: f.path, size_bytes: f.size, fs_id: f.fsid, md5: f.hash.md5 || null, md5_status: f.hash.kind, raw_md5: f.hash.raw || null }))
        };
        const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }));
        const link = element('a'); link.href = url; link.download = 'baidu-file-hashes.json';
        ui.root.append(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
        notice('已导出 ' + files.length + ' 个文件的 JSON 清单');
    }

    function queueRender() {
        if (!ui || state.renderQueued) return;
        state.renderQueued = true;
        requestAnimationFrame(() => { state.renderQueued = false; render(); });
    }

    function render() {
        if (!ui) return;
        ui.panel.hidden = !state.open; ui.backdrop.hidden = !state.open;
        ui.launcher.setAttribute('aria-expanded', String(state.open));
        const fileCount = [...records.values()].filter(f => !f.isdir).length;
        ui.launcher.textContent = '文件哈希' + (fileCount ? ' · ' + fileCount : '');
        ui.directory.textContent = state.scope ? '当前目录：' + state.dir : '打开文件所在目录后，这里会自动显示文件信息。';
        ui.message.textContent = state.message;
        ui.reload.disabled = state.busy;
        ui.reload.textContent = state.busy ? '读取中…' : '读取当前目录';
        const files = visibleFiles();
        ui.summary.textContent = '已载入 ' + fileCount + ' 个文件' + (selected.size ? ' · 已选 ' + selected.size + ' 个' : '') + (state.filter ? ' · 筛选后 ' + files.length + ' 条' : '')
            + (files.length > 300 ? ' · 表格显示前 300 条；复制和导出包含全部筛选结果' : '');
        const selectable = files.filter(f => !f.isdir);
        ui.all.checked = selectable.length > 0 && selectable.every(f => selected.has(f.key));
        ui.all.indeterminate = selectable.some(f => selected.has(f.key)) && !ui.all.checked;
        ui.all.disabled = selectable.length === 0;
        ui.body.replaceChildren();
        for (const file of files.slice(0, 300)) {
            const row = element('tr');
            const checkCell = element('td');
            const check = element('input'); check.type = 'checkbox'; check.disabled = file.isdir;
            check.checked = selected.has(file.key); check.setAttribute('aria-label', '选择 ' + file.name);
            check.addEventListener('change', () => { if (check.checked) selected.add(file.key); else selected.delete(file.key); queueRender(); });
            checkCell.append(check); row.append(checkCell);

            const nameCell = element('td', null, 'name-cell');
            nameCell.append(element('div', (file.isdir ? '📁 ' : '') + file.name, 'filename'));
            if (file.path) { const path = element('div', file.path, 'muted path'); path.title = file.path; nameCell.append(path); }
            row.append(nameCell);

            const sizeCell = element('td');
            sizeCell.append(element('div', file.isdir ? '文件夹' : formatSize(file.size)));
            if (!file.isdir && file.size) sizeCell.append(element('div', file.size + ' 字节', 'muted mono bytes'));
            row.append(sizeCell);

            const hashCell = element('td', null, 'hash-cell');
            if (file.isdir) hashCell.append(element('div', '—', 'muted'));
            else {
                hashCell.append(element('div', file.hash.md5 || file.hash.raw || '—', 'mono hash-value'));
                hashCell.append(element('div', file.hash.label, 'badge ' + file.hash.kind));
                if (file.hash.kind === 'restored') {
                    const details = element('details'); details.append(element('summary', '查看接口原值'));
                    details.append(element('div', file.hash.raw, 'mono raw-value'));
                    details.append(button('复制原值', () => copyText(file.hash.raw)));
                    hashCell.append(details);
                }
                if (state.compare) {
                    const match = file.hash.md5 && file.hash.md5 === state.compare;
                    const label = !file.hash.md5 ? '无法比对' : match ? (file.hash.kind === 'restored' ? '还原候选值匹配' : '云端记录匹配') : '不匹配';
                    hashCell.append(element('div', label, 'comparison ' + (match ? 'match' : 'unmatch')));
                }
            }
            row.append(hashCell);

            const idCell = element('td', null, 'mono id-cell');
            idCell.append(element('div', file.fsid || (file.idUncertain ? '精度已丢失' : '未提供')));
            row.append(idCell);
            const actions = element('td', null, 'actions');
            if (!file.isdir) {
                const copy = button(file.hash.md5 ? '复制 MD5' : '复制原值', () => copyText(file.hash.md5 || file.hash.raw));
                copy.disabled = !file.hash.md5 && !file.hash.raw; actions.append(copy);
            }
            if (file.fsid) actions.append(button('复制 ID', () => copyText(file.fsid)));
            row.append(actions); ui.body.append(row);
        }
        ui.empty.hidden = files.length > 0;
        ui.empty.textContent = state.filter ? '没有符合筛选条件的文件。' : state.loaded ? '当前目录没有文件；可以切换目录，或勾选“显示文件夹”。' : '等待文件列表。可以打开文件所在目录，或点击“读取当前目录”。';
    }

    function openPanel() {
        syncRoute(); state.open = true; render();
        ui.filter.focus();
        if (!state.loaded && !isSharePage() && !state.busy) loadDirectory();
    }
    function closePanel() { state.open = false; render(); ui.launcher.focus(); }

    function mount() {
        if (ui || !document.body) return;
        const host = element('div'); host.id = 'baidu-file-hash-viewer';
        host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483600;';
        const root = host.attachShadow({ mode: 'open' });
        const style = element('style');
        style.textContent = `
      :host{color-scheme:light;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#202b3c}
      *{box-sizing:border-box} [hidden]{display:none!important} button,input{font:inherit} button{cursor:pointer;border:1px solid #d8e0eb;border-radius:8px;padding:7px 11px;color:#273a52;background:#fff;white-space:nowrap} button:hover{background:#edf4ff;border-color:#a9c5ee} button:disabled{cursor:default;opacity:.5} button:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid #2879ef;outline-offset:2px}
      .launcher{position:fixed;right:22px;bottom:28px;pointer-events:auto;background:#236ae6;color:#fff;border:0;border-radius:24px;padding:12px 18px;box-shadow:0 4px 20px #1d498d3d}.launcher:hover{background:#1c59c1;color:#fff}
      .backdrop{position:fixed;inset:0;background:#18253855;pointer-events:auto}.panel{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);width:min(1200px,calc(100vw - 32px));max-height:calc(100vh - 48px);background:#fff;border-radius:16px;box-shadow:0 16px 70px #13274855;pointer-events:auto;display:flex;flex-direction:column;overflow:hidden}
      header{display:flex;align-items:center;gap:16px;padding:20px 22px 14px;border-bottom:1px solid #e7edf6} .heading{flex:1;min-width:0} h2{font-size:20px;line-height:1.3;margin:0 0 6px;font-weight:650}.directory{font-size:12px;color:#697a91;overflow-wrap:anywhere}.close{font-size:24px;line-height:1;padding:6px 10px;align-self:flex-start}
      .toolbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:14px 22px 10px}.toolbar input[type=search]{flex:1;min-width:180px;width:210px;border:1px solid #d8e0eb;padding:8px 10px;border-radius:8px;background:#fff;color:#202b3c}.toolbar label{display:flex;gap:5px;align-items:center;font-size:12px}.primary{color:#236ae6}
      .comparebar{padding:0 22px 12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px;color:#687a91}.comparebar input{width:min(355px,100%);padding:7px 9px;border:1px solid #d8e0eb;border-radius:8px;font-family:ui-monospace,Consolas,monospace;font-size:12px;color:#202b3c;background:#fff}.compareerror{color:#a75618}.summary{padding:0 22px 10px;font-size:12px;color:#65788f}.scroll{overflow:auto;min-height:150px;max-height:55vh;border-top:1px solid #e7edf6}
      table{border-collapse:collapse;width:100%;text-align:left;font-size:12px} th{position:sticky;top:0;background:#f4f7fb;color:#526880;font-weight:600;z-index:1;white-space:nowrap}th,td{padding:12px 10px;border-bottom:1px solid #e7edf6;vertical-align:top}th:first-child,td:first-child{padding-left:22px;width:38px}th:last-child,td:last-child{padding-right:22px}.filename{font-size:13px;font-weight:550;overflow-wrap:anywhere}.name-cell{min-width:200px;max-width:320px}.path{font-size:11px;max-width:300px;overflow-wrap:anywhere;margin-top:4px}.muted{color:#77879c}.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}.bytes{white-space:nowrap;margin-top:3px;font-size:11px}.hash-value{white-space:nowrap;font-size:12px;user-select:text}.id-cell{white-space:nowrap;font-size:11px}.badge{font-size:11px;margin-top:5px;color:#5276a8}.badge.restored{color:#986018}.badge.unknown{color:#a04c3f}.badge.missing{color:#77879c}details{font-size:11px;margin-top:6px}summary{cursor:pointer;color:#657d9a}.raw-value{margin:5px 0;white-space:nowrap}details button{padding:3px 7px;font-size:11px}.actions{display:flex;flex-direction:column;gap:6px}.actions button{padding:5px 8px;font-size:11px}.comparison{margin-top:5px;font-size:11px}.match{color:#178259}.unmatch{color:#8e6571}
      .empty{padding:44px 24px;text-align:center;color:#6b7e95;font-size:13px}.footer{padding:12px 22px 16px;background:#f8fafd;font-size:11px;color:#718198}.message{font-size:12px;min-height:18px;margin-bottom:7px;color:#236ae6;overflow-wrap:anywhere}
      @media(max-width:650px){.panel{width:calc(100vw - 16px);max-height:calc(100vh - 20px);border-radius:12px}header{padding:16px}.toolbar{padding:12px 16px}.comparebar{padding:0 16px 12px}.toolbar button{padding:7px 8px}.launcher{right:14px;bottom:20px}.scroll{max-height:50vh}.footer{padding:12px 16px}h2{font-size:18px}}
    `;
      root.append(style);
      const launcher = button('文件哈希', openPanel, 'launcher'); launcher.setAttribute('aria-expanded', 'false');
      const backdrop = element('div', null, 'backdrop'); backdrop.hidden = true; backdrop.addEventListener('click', closePanel);
      const panel = element('section', null, 'panel'); panel.hidden = true; panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true'); panel.setAttribute('aria-labelledby', 'bfhv-title');
      const header = element('header'); const heading = element('div', null, 'heading');
      const title = element('h2', '百度网盘 · 文件哈希'); title.id = 'bfhv-title';
      const directory = element('div', '', 'directory'); heading.append(title, directory);
      const close = button('×', closePanel, 'close'); close.setAttribute('aria-label', '关闭文件哈希面板');
      header.append(heading, close); panel.append(header);
      const toolbar = element('div', null, 'toolbar');
      const filter = element('input'); filter.type = 'search'; filter.placeholder = '筛选文件名或路径'; filter.setAttribute('aria-label', '筛选文件名或路径');
      filter.addEventListener('input', () => { state.filter = filter.value; queueRender(); });
      const reload = button('读取当前目录', loadDirectory, 'primary');
      const dirsLabel = element('label'); const dirs = element('input'); dirs.type = 'checkbox';
      dirs.addEventListener('change', () => { state.includeDirs = dirs.checked; queueRender(); });
      dirsLabel.append(dirs, document.createTextNode('显示文件夹'));
      toolbar.append(filter, reload, button('复制清单', copyList), button('导出 JSON', exportJSON), dirsLabel); panel.append(toolbar);
      const comparebar = element('div', null, 'comparebar'); const compare = element('input');
      compare.placeholder = '粘贴要核对的标准 MD5（可选）'; compare.setAttribute('aria-label', '要核对的标准 MD5'); compare.autocomplete = 'off';
      const compareerror = element('span', '', 'compareerror');
      compare.addEventListener('input', () => {
          const value = compare.value.trim().toLowerCase();
          state.compare = /^[0-9a-f]{32}$/.test(value) ? value : '';
          compareerror.textContent = value && !state.compare ? 'MD5 应为 32 位十六进制字符' : '';
          queueRender();
      });
      comparebar.append(compare, compareerror); panel.append(comparebar);
      const summary = element('div', '', 'summary'); panel.append(summary);
      const scroll = element('div', null, 'scroll'); const table = element('table'); const thead = element('thead'); const head = element('tr');
      const allCell = element('th'); const all = element('input'); all.type = 'checkbox'; all.setAttribute('aria-label', '全选当前筛选结果中的文件');
      all.addEventListener('change', () => { for (const f of visibleFiles()) { if (f.isdir) continue; if (all.checked) selected.add(f.key); else selected.delete(f.key); } queueRender(); });
      allCell.append(all); head.append(allCell);
      for (const text of ['文件', '大小', 'MD5 / 还原候选值', '文件 ID', '复制']) head.append(element('th', text));
      thead.append(head); const body = element('tbody'); table.append(thead, body);
      const empty = element('div', '', 'empty'); scroll.append(table, empty); panel.append(scroll);
      const footer = element('div', null, 'footer'); const message = element('div', '', 'message'); message.setAttribute('role', 'status');
      footer.append(message, element('div', '显示云端记录。“已还原”使用已知混淆规则，未读取文件内容重新计算；文件 ID 用于定位网盘条目，不是内容哈希。'));
      panel.append(footer); root.append(backdrop, panel, launcher); document.body.append(host);
      ui = { root, panel, backdrop, launcher, directory, filter, reload, message, summary, all, body, empty };
      root.addEventListener('keydown', event => {
          if (event.key === 'Escape' && state.open) { event.preventDefault(); closePanel(); }
          if (event.key === 'Tab' && state.open) {
              const focusable = [...panel.querySelectorAll('button:not(:disabled),input:not(:disabled),summary')].filter(n => n.getClientRects().length);
              const first = focusable[0], last = focusable[focusable.length - 1];
              if (event.shiftKey && root.activeElement === first) { event.preventDefault(); last.focus(); }
              else if (!event.shiftKey && root.activeElement === last) { event.preventDefault(); first.focus(); }
          }
      });
      render();
  }

    if (document.body) mount();
    else {
        const observer = new MutationObserver(() => { if (document.body) { observer.disconnect(); mount(); } });
        observer.observe(document.documentElement || document, { childList: true, subtree: true });
        document.addEventListener('DOMContentLoaded', mount, { once: true });
    }
    window.addEventListener('hashchange', syncRoute);
    window.addEventListener('popstate', syncRoute);
    // SPA navigation can use pushState without dispatching a browser navigation event.
    setInterval(syncRoute, 1000);
})();
