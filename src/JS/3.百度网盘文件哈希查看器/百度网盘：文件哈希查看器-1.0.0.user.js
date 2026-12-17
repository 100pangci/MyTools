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
 * 每页显示 50 项。全选覆盖全部筛选结果；有勾选时仅导出已选文件，包括被筛选隐藏的文件。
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
    const pageSize = 50;
    let pageIndex = 0;
    let controller;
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

    function clearListing() {
        records.clear();
        selected.clear();
        pageIndex = 0;
        if (ui) ui.scroll.scrollTop = 0;
    }

    function syncRoute() {
        if (state.route === location.href) return;
        controller?.abort();
        state.route = location.href;
        state.epoch++;
        state.generation++;
        state.loadSerial++;
        state.scope = ''; state.dir = null; state.source = ''; state.loaded = false;
        state.busy = false; state.message = '';
        clearListing();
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
        if (!manual && kind === 'list' && (state.scope !== scope || page === 1)) {
            state.generation++;
            state.scope = scope; state.dir = dir; state.source = url.pathname;
            state.loaded = false; state.message = '';
            clearListing();
            // A site request supersedes a manual read; old manual pages must not take over.
            controller?.abort(); state.loadSerial++; state.busy = false;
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
        if (state.busy) {
            controller.abort();
            return;
        }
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
        controller = new AbortController();
        const { signal } = controller;
        state.busy = true; state.message = '正在读取目录…'; queueRender();
        try {
            const limit = 1000;
            let expectedGeneration = state.generation;
            const signatures = new Set();
            for (let page = 1; page <= 100; page++) {
                if (operation !== state.loadSerial || epoch !== state.epoch) return;
                const url = new URL('/api/list', location.origin);
                url.search = new URLSearchParams({ clienttype: '0', app_id: '250528', web: '1', order: 'name', desc: '0', dir, num: String(limit), page: String(page) }).toString();
                const context = requestContext(url, true);
                if (!context) return;
                if (context.generation !== expectedGeneration) return;
                const response = await originalFetch(url.href, { credentials: 'same-origin', cache: 'no-store', signal });
                if (operation !== state.loadSerial || epoch !== state.epoch || expectedGeneration !== state.generation) return;
                if (!response.ok) throw new Error('读取失败：HTTP ' + response.status);
                const body = parseJSON(await response.text());
                if (operation !== state.loadSerial || epoch !== state.epoch || expectedGeneration !== state.generation) return;
                if (Number(body.errno || 0) !== 0) throw new Error('读取失败，错误码 ' + String(body.errno) + '；请确认已登录百度网盘。');
                if (!Array.isArray(body.list)) throw new Error('接口没有返回文件列表，请刷新页面后重试。');
                const signature = body.list.map(f => String(f.fs_id ?? f.path ?? '')).join('|');
                if (body.list.length && signatures.has(signature)) throw new Error('接口重复返回同一页，已停止读取；清单可能不完整。');
                signatures.add(signature);
                // 首屏读取成功后再替换旧结果，并丢弃此前发出的元信息请求。
                if (page === 1) {
                    expectedGeneration = ++state.generation;
                    context.generation = expectedGeneration;
                    state.scope = context.scope;
                    state.dir = dir;
                    state.source = url.pathname;
                    clearListing();
                }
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
            if (operation === state.loadSerial && epoch === state.epoch) {
                const reason = signal.aborted ? '已停止读取' : (error.message || '目录读取失败');
                state.message = reason + (records.size ? '。保留当前列表，内容可能不完整。' : '。');
            }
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
        if (!ui) return;
        clearTimeout(ui.noticeTimer);
        ui.feedback.textContent = text;
        ui.noticeTimer = setTimeout(() => { ui.feedback.textContent = ''; }, 3000);
    }

    async function copyText(text, label = '已复制') {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
            else throw new Error('fallback');
            notice(label);
        } catch (_) {
            const active = ui.root.activeElement;
            const area = element('textarea'); area.value = text;
            area.style.cssText = 'position:fixed;left:0;top:0;opacity:0;width:1px;height:1px;';
            ui.panel.append(area); area.focus(); area.select();
            let copied = false;
            try { copied = document.execCommand('copy'); } catch (_) { /* 提示手动复制 */ }
            area.remove();
            if (active && typeof active.focus === 'function') active.focus();
            notice(copied ? label : '自动复制失败，请选中面板里的文字手动复制。');
        }
    }

    function visibleFiles() {
        const filter = state.filter.trim().toLowerCase();
        return [...records.values()].filter(f => (!f.isdir || state.includeDirs)
            && (!ui.matches.checked || f.hash.md5 === state.compare)
            && (!filter || [f.name, f.path, f.fsid, f.hash.md5, f.hash.raw].some(v => v.toLowerCase().includes(filter))));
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

    function updateSelection() {
        const files = ui.selectable;
        const count = files.reduce((n, f) => n + Number(selected.has(f.key)), 0);
        ui.all.checked = files.length > 0 && count === files.length;
        ui.all.indeterminate = count > 0 && count < files.length;
        ui.all.disabled = !files.length;
        ui.clear.hidden = !selected.size;
        ui.scope.textContent = selected.size
            ? `已选 ${selected.size} 个文件` + (selected.size > count ? `（筛选外 ${selected.size - count} 个）` : '')
            : `全部筛选结果 · ${files.length} 个文件`;
        ui.copy.disabled = ui.save.disabled = !selected.size && !files.length;
        for (const check of ui.body.querySelectorAll('input')) {
            check.checked = selected.has(check.value);
            check.closest('tr').classList.toggle('selected', check.checked);
        }
    }

    function resetPage() {
        pageIndex = 0;
        ui.scroll.scrollTop = 0;
        queueRender();
    }

    function render() {
        if (!ui) return;
        ui.launcher.setAttribute('aria-expanded', String(state.open));
        const fileCount = [...records.values()].filter(f => !f.isdir).length;
        ui.launcher.textContent = '文件哈希' + (fileCount ? ' · ' + fileCount : '');
        if (!state.open) return;
        ui.directory.textContent = ui.directory.title = currentDir();
        ui.message.textContent = state.message;
        ui.reload.hidden = isSharePage() || state.source === '/share/list' || /^\/aipan\//.test(location.pathname);
        ui.reload.textContent = state.busy ? '停止读取' : '读取当前目录';
        const files = visibleFiles();
        ui.selectable = files.filter(f => !f.isdir);
        const pages = Math.max(1, Math.ceil(files.length / pageSize));
        pageIndex = Math.min(pageIndex, pages - 1);
        ui.summary.textContent = `已载入 ${fileCount} 个文件 · 显示 ${files.length} 项`;
        if (state.compare) {
            const hits = ui.selectable.filter(f => f.hash.md5 === state.compare).length;
            ui.summary.textContent += ` · 匹配 ${hits} 个`;
        }
        ui.pager.hidden = pages === 1;
        ui.position.textContent = `${pageIndex + 1} / ${pages}`;
        ui.prev.disabled = !pageIndex;
        ui.next.disabled = pageIndex + 1 >= pages;
        ui.body.replaceChildren();
        for (const file of files.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize)) {
            const row = element('tr');
            const checkCell = element('td');
            const check = element('input'); check.type = 'checkbox'; check.disabled = file.isdir;
            check.value = file.key; check.setAttribute('aria-label', '选择 ' + file.name);
            check.addEventListener('change', () => { if (check.checked) selected.add(file.key); else selected.delete(file.key); updateSelection(); });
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
                const copy = button(file.hash.kind === 'restored' ? '复制候选值' : file.hash.md5 ? '复制 MD5' : '复制原值', () => copyText(file.hash.md5 || file.hash.raw));
                copy.disabled = !file.hash.md5 && !file.hash.raw; actions.append(copy);
            }
            if (file.size && !file.isdir) actions.append(button('复制字节数', () => copyText(file.size, '已复制精确字节数')));
            if (file.fsid) actions.append(button('复制 ID', () => copyText(file.fsid)));
            row.append(actions); ui.body.append(row);
        }
        ui.empty.hidden = files.length > 0;
        updateSelection();
        ui.empty.textContent = state.busy ? '正在读取目录…'
            : state.filter || ui.matches.checked ? '没有符合条件的项目，请调整筛选或比对条件。'
            : state.loaded ? (records.size ? '此目录仅有文件夹，勾选“显示文件夹”即可查看。' : '此目录为空。')
            : ui.reload.hidden ? '请在网盘页面打开文件目录，列表会自动更新。' : '点击“读取当前目录”获取文件列表。';
    }

    function openPanel() {
        syncRoute(); state.open = true; render();
        ui.feedback.textContent = '';
        ui.panel.showModal();
        if (!state.loaded && !ui.reload.hidden && !state.busy) loadDirectory();
    }

    function closePanel() { ui.panel.close(); }

    function mount() {
        if (ui || !document.body) return;
        const host = element('div'); host.id = 'baidu-file-hash-viewer';
        host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483600;';
        const root = host.attachShadow({ mode: 'open' });
        const style = element('style');
        style.textContent = `
        .launcher,.panel{font:14px/1.5 system-ui,"Microsoft YaHei",sans-serif;pointer-events:auto;color-scheme:light}
        *{box-sizing:border-box} [hidden]{display:none!important}
        button,input{font:inherit;color:inherit;background:white;border:1px solid #ced9e8;border-radius:9px;padding:8px 12px}
        button,summary,input[type=checkbox]{cursor:pointer}button{white-space:nowrap;font-weight:500}
        button:hover:enabled{background:#eef5ff;border-color:#86afff}button:disabled{opacity:.5;cursor:default}
        :focus-visible{outline:2px solid #2563eb;outline-offset:2px}input[type=checkbox]{accent-color:#175ce0;width:16px;height:16px;margin:0}
        .launcher,.primary{background:#175ce0;color:white;border:0;padding:9px 15px}
        .launcher{position:fixed;right:20px;bottom:26px;border-radius:24px;padding:12px 18px;box-shadow:0 5px 18px #174ebe44}
        .launcher:hover:enabled,.primary:hover:enabled{background:#114bbb}
        .panel{padding:0;border:0;border-radius:18px;width:min(1180px,96vw);max-width:none;max-height:92vh;max-height:92dvh;color:#172b49;background:white;box-shadow:0 24px 80px #07193644;overscroll-behavior:contain}
        .panel[open]{display:flex;flex-direction:column}
        .panel::backdrop{background:#12223f66;overflow:hidden;overscroll-behavior:contain}
        header,.toolbar,.comparebar,.nav,.pager,.batch,label{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
        header,.toolbar,.comparebar,.nav,.footer{padding:8px 22px;flex:none}
        header{padding-block:18px;border-bottom:1px solid #e4ebf5;flex-wrap:nowrap}.heading,.scope{flex:1;min-width:0}
        h2{font-size:19px;margin:0 0 2px}h2:before{content:'#';margin-right:9px;color:#175ce0}
        .directory{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.close{font-size:23px;line-height:1;border:0;color:#526681}
        .toolbar{padding-top:16px}.toolbar input[type=search]{flex:1;min-width:160px}
        .comparebar,.nav,.footer,.directory,.muted{font-size:12px;color:#586c86}.comparebar input[type=text]{width:min(100%,340px)}
        .compareerror,.unknown,.unmatch{color:#aa402c}.nav{justify-content:space-between}.nav button,.actions button,details button{font-size:12px;padding:5px 9px}
        .scroll{overflow:auto;min-height:150px;max-height:53vh;overscroll-behavior:contain;border-block:1px solid #e1e9f3}
        table{border-spacing:0;width:100%;text-align:left;font-size:13px}th{position:sticky;top:0;background:#f2f6fc;color:#435978;z-index:1;white-space:nowrap}
        th,td{padding:12px;border-bottom:1px solid #e7edf6;vertical-align:top;overflow-wrap:anywhere}th:first-child,td:first-child{padding-left:22px;width:45px}
        tr:hover{background:#f8faff}.selected{background:#eff6ff}.filename{font-weight:600}.name-cell{max-width:280px}.path,.bytes{margin-top:5px}
        .mono,.comparebar input[type=text]{font:12px/1.6 ui-monospace,Consolas,monospace;user-select:text}.hash-cell{width:285px}.hash-value{font-size:13px}.id-cell{max-width:185px}
        .badge,.comparison{display:inline-block;margin:5px 6px 0 0;padding:2px 7px;border-radius:5px;font-size:11px;background:#edf2f8;color:#516480}
        .recorded{color:#1956b8;background:#eaf2ff}.restored{color:#90520c;background:#fff3da}.match{background:#daf7ec;color:#096843}.unmatch{color:#954234}
        details{margin-top:6px;font-size:12px}summary,.actions button,.scope{color:#1556c8}.actions{width:125px}.actions button{display:block;background:transparent;border:0;padding:3px 7px}
        .empty{padding:40px 15px;text-align:center;color:#586c86}.footer{padding-block:12px}.batch{margin-bottom:8px;font-size:13px}.scope{font-weight:600}.message:not(:empty){margin-bottom:8px;color:#1556c8;overflow-wrap:anywhere}
        @media(max-width:900px){
            header,.toolbar,.comparebar,.nav,.footer{padding:7px 14px;gap:8px}.panel{border-radius:13px}h2{font-size:16px}
            table,thead,tbody{display:block}thead{position:sticky;top:0;z-index:1}th{display:none}th:first-child{display:flex;align-items:center;gap:8px;width:100%;padding:9px 14px}th:first-child:after{content:'全选筛选结果'}
            tr{display:grid;grid-template-columns:22px minmax(0,1fr);padding:10px 14px;border-bottom:1px solid #e1e9f3}thead tr{display:block;padding:0}
            td,td:first-child{grid-column:2;width:auto;max-width:none!important;padding:3px 0;border:none}td:first-child{grid-column:1;grid-row:1}
            .hash-cell,.actions{width:auto}.actions button,.bytes{display:inline-block}.bytes{margin:0 0 0 8px}.id-cell:before{content:'ID · '}.id-cell div{display:inline}
            .batch{gap:6px}.scope{flex-basis:100%}.batch button,header button{padding:7px 9px}.scroll{min-height:200px}.path{font-size:11px}
        }
        @media(max-height:600px){.panel[open]{display:block}.scroll{max-height:none;overflow:visible}}
        `;
        root.append(style);
        const launcher = button('文件哈希', openPanel, 'launcher'); launcher.setAttribute('aria-expanded', 'false');
        const panel = element('dialog', null, 'panel');
        panel.setAttribute('aria-labelledby', 'bfhv-title');
        panel.setAttribute('closedby', 'any');
        panel.addEventListener('close', () => { state.open = false; render(); });
        if (!('closedBy' in panel)) {
            // 仅在遮罩上按下并松开才关闭，避免拖选哈希时误关。
            let pressedOutside = false;
            function outside(event) {
                if (event.target !== panel) return false;
                const r = panel.getBoundingClientRect();
                return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
            }
            panel.addEventListener('pointerdown', event => { pressedOutside = outside(event); });
            panel.addEventListener('click', event => {
                if (pressedOutside && outside(event)) closePanel();
                pressedOutside = false;
            });
        }
        const header = element('header'); const heading = element('div', null, 'heading');
        const title = element('h2', '百度网盘 · 文件哈希'); title.id = 'bfhv-title';
        const directory = element('div', '', 'directory'); heading.append(title, directory);
        const close = button('×', closePanel, 'close'); close.setAttribute('aria-label', '关闭文件哈希面板');
        header.append(heading, close); panel.append(header);
        const toolbar = element('div', null, 'toolbar');
        const filter = element('input'); filter.type = 'search'; filter.placeholder = '搜索文件名、路径、MD5 或 ID'; filter.setAttribute('aria-label', '搜索文件名、路径、MD5 或 ID');
        filter.addEventListener('input', () => { state.filter = filter.value; resetPage(); });
        const reload = button('读取当前目录', loadDirectory, 'primary');
        const dirsLabel = element('label'); const dirs = element('input'); dirs.type = 'checkbox';
        dirs.addEventListener('change', () => { state.includeDirs = dirs.checked; resetPage(); });
        dirsLabel.append(dirs, document.createTextNode('显示文件夹'));
        filter.autofocus = true; header.insertBefore(reload, close);
        toolbar.append(filter, dirsLabel); panel.append(toolbar);
        const comparebar = element('div', null, 'comparebar'); const compare = element('input');
        compare.type = 'text'; compare.placeholder = '粘贴要核对的标准 MD5（可选）'; compare.setAttribute('aria-label', '要核对的标准 MD5'); compare.autocomplete = 'off';
        const compareerror = element('span', '', 'compareerror');
        const matchLabel = element('label');
        const matches = element('input'); matches.type = 'checkbox'; matches.disabled = true;
        matches.addEventListener('change', resetPage);
        matchLabel.append(matches, '仅看匹配');
        compareerror.id = 'bfhv-compare-error';
        compare.setAttribute('aria-describedby', compareerror.id);
        compareerror.setAttribute('role', 'status');
        compare.addEventListener('input', () => {
            const value = compare.value.trim().toLowerCase();
            state.compare = /^[0-9a-f]{32}$/.test(value) ? value : '';
            compareerror.textContent = value && !state.compare ? 'MD5 应为 32 位十六进制字符' : '';
            matches.disabled = !state.compare;
            if (!state.compare) matches.checked = false;
            compare.setAttribute('aria-invalid', String(Boolean(compareerror.textContent)));
            resetPage();
        });
        comparebar.append(compare, matchLabel, compareerror); panel.append(comparebar);
        const nav = element('div', null, 'nav');
        const summary = element('div', '', 'summary');
        const pager = element('div', null, 'pager');
        const position = element('span');
        function turnPage(delta) {
            pageIndex += delta;
            scroll.scrollTop = 0;
            render();
        }
        const prev = button('上一页', () => turnPage(-1));
        const next = button('下一页', () => turnPage(1));
        pager.append(prev, position, next); nav.append(summary, pager); panel.append(nav);
        const scroll = element('div', null, 'scroll'); const table = element('table'); const thead = element('thead'); const head = element('tr');
        const allCell = element('th'); const all = element('input'); all.type = 'checkbox'; all.setAttribute('aria-label', '全选当前筛选结果中的文件');
        all.addEventListener('change', () => { for (const f of ui.selectable) { if (all.checked) selected.add(f.key); else selected.delete(f.key); } updateSelection(); });
        allCell.append(all); head.append(allCell);
        for (const text of ['文件', '大小', 'MD5 / 还原候选值', '文件 ID', '复制']) head.append(element('th', text));
        thead.append(head); const body = element('tbody'); table.append(thead, body);
        const empty = element('div', '', 'empty'); scroll.append(table, empty); panel.append(scroll);
        const footer = element('div', null, 'footer'); const message = element('div', '', 'message'); message.setAttribute('role', 'status');
        const batch = element('div', null, 'batch');
        const scope = element('span', '', 'scope'); scope.setAttribute('role', 'status');
        const clear = button('清空选择', () => { selected.clear(); updateSelection(); });
        const copy = button('复制清单', copyList);
        const save = button('导出 JSON', exportJSON, 'primary');
        batch.append(scope, clear, copy, save);
        const feedback = element('div', '', 'message'); feedback.setAttribute('role', 'status');
        footer.append(batch, feedback, message, element('div', '仅查看云端元信息。还原候选值未经文件内容校验，文件 ID 仅用于定位。'));
        panel.append(footer); root.append(panel, launcher); document.body.append(host);
        ui = { root, panel, launcher, directory, filter, reload, message, feedback, summary, all, body, empty,
            scroll, pager, position, prev, next, matches, scope, clear, copy, save };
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
