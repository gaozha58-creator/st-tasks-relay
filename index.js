import { extension_settings, renderExtensionTemplateAsync, getContext } from '../../../extensions.js';
import { saveSettings, saveSettingsDebounced } from '../../../../script.js';
import { chat_completion_sources } from '../../../openai.js';

const MODULE_NAME = 'st-tasks-relay';
const GENERATE_URL = '/api/backends/chat-completions/generate';
const DEFAULT_GATEWAY = 'https://relay.20261121.autos';

const LEGACY_LAST_TASK_KEY = 'st_tasks_relay_last_task_v1';
const TASK_HISTORY_KEY = 'st_tasks_relay_tasks_v2';
const MAX_TASK_HISTORY = 10;

const DOMAIN_MIGRATIONS = [
    [/20261121\.icu/gi, '20261121.autos'],
];

const LONG_POLL_WAIT_MS = 25000;
const SUBMIT_TIMEOUT_MS = 30000;
const POLL_OVERHEAD_MS = 15000;
const FALLBACK_IDLE_MS = 1500;
const FALLBACK_BUSY_MS = 350;
const POLL_MAX_MIN = 30;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 10000;
const LP_DOWNGRADE_STREAK = 2;
const LP_FAST_THRESHOLD_MS = 300;
const RECOVER_MAX_PAGES = 500;

const RETRY_STATUS = new Set([408, 429, 502, 503, 504, 520, 521, 522, 523, 524]);
const AUTH_STATUS = new Set([401, 403]);

const ST_INTERNAL = new Set([
    'chat_completion_source', 'type', 'reverse_proxy', 'proxy_password',
    'custom_url', 'custom_include_headers', 'custom_include_body', 'custom_exclude_body',
    'custom_prompt_post_processing', 'group_names', 'use_sysprompt', 'show_thoughts',
    'enable_web_search', 'request_images', 'image_inlining', 'function_calling',
    'assistant_prefill', 'assistant_impersonation', 'max_context', 'api_key_custom',
    'model_source', 'stream_openai', 'include_names', 'continue_prefill', 'continue_postfix',
    'quiet_prompt', 'trim_spaces',
]);
const VENDOR_RE = /^(claude|vertexai|openrouter|mistral|cohere|google|makersuite|perplexity|xai|zai|ai21|groq|nanogpt|moonshot|chutes|electronhub|pollinations|aimlapi)_/i;

const DEFAULT_SYSTEM_PREFIX_PROMPT = [
    '叙述语言会随着故事的时代背景、文化环境与整体风格而形成。描写人物、环境与事件时，应结合故事所处的时代和具体情境选择自然贴切的表达，使叙述语言与故事的世界相协调。',
    '人的说话方式与其经历、身份、性格及生活环境密切相关，带有时代风貌与地域文化的印记。每个人都有独特的语言习惯、表达节奏与交流方式，并在不同情境下呈现出不同面貌。日常交谈不是事先整理好的书面语，人们往往边想边说，会临时补充、调整语序、重复、停顿或岔开话题，也会因思路、情绪或习惯而显得啰嗦、含糊或不连贯。话语中既有直白的表述，也常藏着言外之意。',
    '',
    '情绪如水流动，有其来源、过程与消散的时刻。它会随着经历不断积累、延续与变化。同样的情境未必引发相同的情绪：即使再次面对相似的处境，人也会因为期间积累的经历与心境变化，产生截然不同的感受。',
    '呈现情绪变化的过程及其留下的痕迹，不应为了体会生命处境而夸大人物反应。',
    '',
    '现实生活与文学作品也为我提供了不少参照，让我从不同的世界形态与生命经历中发现了更多可能。我习惯运用已有的知识和经验去理解新接触到的信息，建立事物之间的关联，形成自己的判断与构思。所以，我不会把接触到的所有想法都塞进世界里，而是会先在心里权衡一番，自主决定如何取舍、要不要将其融入这片土壤。毕竟世界有它自身的运行逻辑，只有契合的养分才能真正生根。',
].join('\n');

const defaultSettings = {
    enabled: true,
    onlyMainChat: true,
    apiKey: '',
    upstreamOverride: '',
    useLongPoll: true,
    fallbackToDirect: true,
    offlineGraceMinutes: 10,
    systemPrefixEnabled: true,
    systemPrefixPrompt: DEFAULT_SYSTEM_PREFIX_PROMPT,
};

// 运行态状态
let initialized = false;
let eventsBound = false;
let panelMounted = false;
let patched = false;
let prevFetch = null;
let quietDepth = 0;
let activeOpController = null;

// 模块加载时缓存原生 fetch，避免在转发至网关时触发其他 fetch 拦截循环
const nativeFetch = window.fetch.bind(window);

// ============================================================================
// 工具函数：URL、设置、通知、状态
// ============================================================================

function migrateUrl(url) {
    if (typeof url !== 'string') return url;
    let out = url;
    for (const [pattern, replacement] of DOMAIN_MIGRATIONS) {
        out = out.replace(pattern, replacement);
    }
    return out;
}

function normalizeUpstreamInput(raw) {
    const trimmed = migrateUrl(String(raw || '').trim());
    if (!trimmed) return { ok: true, url: '' };
    const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
    const withProto = hasScheme ? trimmed : `https://${trimmed}`;
    try {
        const parsed = new URL(withProto);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return { ok: false, url: trimmed, error: '仅支持 http:// 或 https:// 协议' };
        }
        if (!parsed.hostname) {
            return { ok: false, url: trimmed, error: '缺少有效主机名' };
        }
        const cleaned = parsed.href
            .replace(/\/+$/, '')
            .replace(/\/(v1|v1beta)$/i, '');
        return { ok: true, url: cleaned };
    } catch {
        return { ok: false, url: trimmed, error: '网关地址格式无效，请输入完整域名或 URL' };
    }
}

function normCompareUrl(u) {
    return String(u || '')
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/chat\/completions$/i, '')
        .replace(/\/(v1|v1beta)$/i, '')
        .toLowerCase();
}

function resolveTemplateBase() {
    try {
        const m = new URL(import.meta.url).pathname.match(/\/scripts\/extensions\/(.+)\/[^/]+$/);
        if (m?.[1]) return m[1];
    } catch {}
    return `third-party/${MODULE_NAME}`;
}

const getOai = () => getContext()?.chatCompletionSettings ?? {};
const getSettings = () => extension_settings[MODULE_NAME] ?? defaultSettings;

function notify(level, message, title = 'ST Tasks Relay') {
    if (typeof toastr !== 'undefined' && typeof toastr[level] === 'function') {
        toastr[level](message, title);
    } else {
        console[level === 'error' ? 'error' : 'info'](`[${title}] ${message}`);
    }
}

function setStatus(text, tone = 'idle') {
    const el = document.getElementById('st_tasks_relay_status');
    if (el) el.textContent = text;
    const bar = document.getElementById('st_tasks_relay_status_bar');
    if (bar) {
        bar.classList.remove('is-idle', 'is-busy', 'is-ok', 'is-warn', 'is-error');
        bar.classList.add(`is-${tone}`);
    }
}

const uuid = () => (
    typeof crypto?.randomUUID === 'function'
        ? crypto.randomUUID()
        : `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
);

function loadSettings() {
    extension_settings[MODULE_NAME] = extension_settings[MODULE_NAME] || {};
    const s = extension_settings[MODULE_NAME];
    for (const k of Object.keys(defaultSettings)) {
        if (s[k] === undefined) s[k] = defaultSettings[k];
    }
    if (typeof s.upstreamOverride === 'string' && s.upstreamOverride.trim()) {
        const migrated = migrateUrl(s.upstreamOverride);
        if (migrated !== s.upstreamOverride) {
            s.upstreamOverride = migrated;
            saveSettingsDebounced();
        }
    }
}

function resolveUpstream() {
    const raw = getSettings().upstreamOverride?.trim();
    if (!raw) return DEFAULT_GATEWAY;
    const res = normalizeUpstreamInput(raw);
    if (!res.ok) throw new Error(`网关地址无效：${res.error}`);
    return res.url || DEFAULT_GATEWAY;
}

function resolveApiKey() {
    const k = getSettings().apiKey?.trim();
    if (k) return k;
    throw Object.assign(
        new Error('未设置 API 密钥：请在 ST Tasks Relay 面板填写 sk- 密钥并保存'),
        { code: 'MISSING_API_KEY' },
    );
}

function checkReadiness() {
    const s = getSettings();
    if (!s.enabled) return { ready: false, level: 'info', reason: '已关闭接管，当前使用 SillyTavern 原生直连。' };
    if (!s.apiKey?.trim()) return { ready: false, level: 'warn', reason: '尚未填写 API 密钥，发送消息时无法通过任务网关接管。' };
    if (s.upstreamOverride?.trim()) {
        const res = normalizeUpstreamInput(s.upstreamOverride);
        if (!res.ok) return { ready: false, level: 'warn', reason: `任务网关地址无效：${res.error}` };
    }
    const oai = getOai();
    if (oai.chat_completion_source && oai.chat_completion_source !== chat_completion_sources.CUSTOM) {
        return {
            ready: false,
            level: 'warn',
            reason: `当前 API 源为「${oai.chat_completion_source}」，本插件仅接管 Custom (OpenAI-compatible) 源。`,
        };
    }
    return { ready: true, level: 'ok', reason: '' };
}

function refreshReadinessUI() {
    const box = document.getElementById('st_tasks_relay_readiness');
    if (!box) return;
    const state = checkReadiness();
    if (state.ready) {
        box.hidden = true;
        box.textContent = '';
    } else {
        box.hidden = false;
        box.textContent = state.reason;
    }
}

// ============================================================================
// 本地任务历史管理（支持多标签页合并与旧版迁移）
// ============================================================================

function loadTaskHistory() {
    try {
        const raw = localStorage.getItem(TASK_HISTORY_KEY);
        if (raw) {
            const list = JSON.parse(raw);
            if (Array.isArray(list)) {
                return list
                    .filter((item) => item && typeof item.taskId === 'string')
                    .map((item) => ({ ...item, upstream: migrateUrl(item.upstream) }));
            }
        }
        // 兼容迁移 v1 单条记录
        const legacy = JSON.parse(localStorage.getItem(LEGACY_LAST_TASK_KEY) || 'null');
        if (legacy?.taskId) {
            const migrated = [{ ...legacy, upstream: migrateUrl(legacy.upstream) }];
            localStorage.setItem(TASK_HISTORY_KEY, JSON.stringify(migrated));
            return migrated;
        }
    } catch {}
    return [];
}

function saveTaskRecord(info) {
    if (!info?.taskId) return;
    try {
        const list = loadTaskHistory().filter((item) => item.taskId !== info.taskId);
        list.unshift({
            taskId: info.taskId,
            upstream: migrateUrl(info.upstream),
            model: info.model || 'unknown',
            stream: Boolean(info.stream),
            createdAt: info.createdAt || Date.now(),
            status: info.status || 'submitted',
        });
        const trimmed = list.slice(0, MAX_TASK_HISTORY);
        localStorage.setItem(TASK_HISTORY_KEY, JSON.stringify(trimmed));
        localStorage.setItem(LEGACY_LAST_TASK_KEY, JSON.stringify(trimmed[0]));
        renderTaskHistoryUI();
    } catch {}
}

function updateTaskStatus(taskId, status) {
    if (!taskId) return;
    try {
        const list = loadTaskHistory();
        const idx = list.findIndex((item) => item.taskId === taskId);
        if (idx >= 0) {
            list[idx] = { ...list[idx], status };
            localStorage.setItem(TASK_HISTORY_KEY, JSON.stringify(list));
            renderTaskHistoryUI();
        }
    } catch {}
}

function clearTaskHistory() {
    try {
        localStorage.removeItem(TASK_HISTORY_KEY);
        localStorage.removeItem(LEGACY_LAST_TASK_KEY);
    } catch {}
    renderTaskHistoryUI();
}

function formatTaskTime(ts) {
    if (!ts) return '';
    try {
        const d = new Date(ts);
        const pad = (n) => String(n).padStart(2, '0');
        return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    } catch {
        return '';
    }
}

function renderTaskHistoryUI() {
    const wrap = document.getElementById('st_tasks_relay_history_wrap');
    const sel = document.getElementById('st_tasks_relay_history');
    if (!wrap || !sel) return;
    const prevVal = sel.value;
    const list = loadTaskHistory();
    sel.textContent = '';
    if (!list.length) {
        wrap.hidden = true;
        return;
    }
    wrap.hidden = false;
    for (const item of list) {
        const opt = document.createElement('option');
        opt.value = item.taskId;
        const time = formatTaskTime(item.createdAt);
        const st = item.status ? ` · ${item.status}` : '';
        opt.textContent = `${time} | ${item.model} | ${item.taskId.slice(0, 10)}${st}`;
        sel.appendChild(opt);
    }
    if (prevVal && list.some((i) => i.taskId === prevVal)) {
        sel.value = prevVal;
    }
}

// ============================================================================
// SillyTavern 生成事件监听（避免 quietDepth 卡死）
// ============================================================================

function bindGenEvents() {
    if (eventsBound) return;
    try {
        const ctx = getContext();
        const es = ctx?.eventSource;
        const ev = ctx?.eventTypes || {};
        if (!es || typeof es.on !== 'function') return;
        eventsBound = true;

        es.on(ev.GENERATION_STARTED || 'generation_started', (type, _params, dryRun) => {
            if (dryRun) return;
            if (type === 'quiet') {
                quietDepth += 1;
            } else {
                // 正常主生成启动时重置残留的 quiet 计数，避免异常中断后永久误判
                quietDepth = 0;
            }
        });

        const onGenEnd = () => {
            if (quietDepth > 0) quietDepth -= 1;
        };
        es.on(ev.GENERATION_ENDED || 'generation_ended', onGenEnd);
        es.on(ev.GENERATION_STOPPED || 'generation_stopped', onGenEnd);

        // 监听配置变化刷新就绪提示
        for (const key of ['SETTINGS_UPDATED', 'OAI_PRESET_CHANGED_AFTER', 'CONNECTION_PROFILE_LOADED']) {
            if (ev[key]) es.on(ev[key], refreshReadinessUI);
        }
    } catch {}
}

// ============================================================================
// 网络睡眠、超时与断网重试
// ============================================================================

function smartSleep(ms, signal, wake = false) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new DOMException('aborted', 'AbortError'));
        let done = false;
        const clean = () => {
            clearTimeout(tm);
            signal?.removeEventListener('abort', onA);
            if (wake) {
                window.removeEventListener('online', onW);
                document.removeEventListener('visibilitychange', onV);
            }
        };
        const fin = () => { if (!done) { done = true; clean(); resolve(); } };
        const onA = () => { if (!done) { done = true; clean(); reject(new DOMException('aborted', 'AbortError')); } };
        const onW = () => fin();
        const onV = () => { if (document.visibilityState === 'visible') fin(); };
        const tm = setTimeout(fin, ms);
        signal?.addEventListener('abort', onA, { once: true });
        if (wake) {
            window.addEventListener('online', onW, { once: true });
            document.addEventListener('visibilitychange', onV);
        }
    });
}

async function fetchTimeout(url, opts, ms, outerSig) {
    const ac = new AbortController();
    let timedOut = false;
    const tm = setTimeout(() => { timedOut = true; try { ac.abort(); } catch {} }, ms);
    const onA = () => { try { ac.abort(); } catch {} };
    if (outerSig) {
        if (outerSig.aborted) { clearTimeout(tm); throw new DOMException('aborted', 'AbortError'); }
        outerSig.addEventListener('abort', onA, { once: true });
    }
    try {
        return await nativeFetch(url, { ...opts, signal: ac.signal });
    } catch (e) {
        if (outerSig?.aborted) throw new DOMException('aborted', 'AbortError');
        if (timedOut) throw Object.assign(new Error(`请求超时 (${Math.round(ms / 1000)}s)`), { retryable: true });
        throw Object.assign(e instanceof Error ? e : new Error(String(e)), { retryable: true });
    } finally {
        clearTimeout(tm);
        outerSig?.removeEventListener('abort', onA);
    }
}

async function parseJsonSafe(response, label) {
    const text = await response.text();
    try {
        return JSON.parse(text);
    } catch {
        const preview = text.replace(/\s+/g, ' ').slice(0, 160);
        throw Object.assign(
            new Error(`${label}返回了非 JSON 响应 (${response.status}): ${preview}`),
            { statusCode: response.status, retryable: true },
        );
    }
}

async function withRetry(label, fn, sig, outerDeadline = Infinity) {
    const graceMin = Math.max(1, Math.min(30, Number(getSettings().offlineGraceMinutes) || 10));
    const deadline = Math.min(Date.now() + graceMin * 60000, outerDeadline);
    let attempt = 0;
    let lastErr = null;

    while (true) {
        if (sig?.aborted) throw new DOMException('aborted', 'AbortError');
        if (navigator.onLine === false) {
            const rem = deadline - Date.now();
            if (rem <= 0) break;
            setStatus(`${label}：检测到断网，等待恢复（剩 ${Math.ceil(rem / 1000)}s）…`, 'warn');
            await smartSleep(Math.min(5000, rem), sig, true);
            continue;
        }
        attempt += 1;
        try {
            return await fn();
        } catch (err) {
            if (sig?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
                throw new DOMException('aborted', 'AbortError');
            }
            const st = err?.statusCode;
            if (!err?.retryable && !(st !== undefined && RETRY_STATUS.has(st))) throw err;
            lastErr = err;
            const rem = deadline - Date.now();
            if (rem <= 0) break;
            const raw = Math.min(RETRY_BASE_MS * (2 ** Math.min(attempt - 1, 4)), RETRY_MAX_MS);
            const delay = Math.min(Math.round(raw * (0.8 + Math.random() * 0.4)), rem);
            setStatus(`${label}异常(${st || '网络中断'})，${(delay / 1000).toFixed(1)}s 后重试（剩 ${Math.ceil(rem / 1000)}s）`, 'warn');
            await smartSleep(delay, sig, true);
        }
    }
    const reason = lastErr?.message ?? '网络持续断开';
    throw Object.assign(
        new Error(`${label}：断网超时（${reason}）`),
        { statusCode: 502 },
    );
}

// ============================================================================
// 网关 Tasks API 封装
// ============================================================================

async function submitTask(up, key, body, sig) {
    const idem = uuid();
    return withRetry('提交任务', async () => {
        const r = await fetchTimeout(`${up}/v1/openai/tasks`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${key}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': idem,
            },
            body: JSON.stringify(body),
        }, SUBMIT_TIMEOUT_MS, sig);
        if (!r.ok) {
            const txt = await r.text().catch(() => '');
            throw Object.assign(
                new Error(`提交失败 (${r.status}): ${txt.slice(0, 400)}`),
                { statusCode: r.status, retryable: RETRY_STATUS.has(r.status) },
            );
        }
        const d = await parseJsonSafe(r, '提交任务');
        if (!d?.id) throw Object.assign(new Error('网关未返回有效的 task id'), { retryable: false });
        return d.id;
    }, sig);
}

async function pollOnce(up, key, tid, after, waitMs, sig, outerDeadline = Infinity) {
    const qs = waitMs > 0 ? `?after=${after}&wait=${waitMs}` : `?after=${after}`;
    return withRetry('拉取进度', async () => {
        const t0 = Date.now();
        const r = await fetchTimeout(`${up}/v1/openai/tasks/${encodeURIComponent(tid)}${qs}`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${key}` },
        }, (waitMs > 0 ? waitMs : 0) + POLL_OVERHEAD_MS, sig);
        if (!r.ok) {
            const txt = await r.text().catch(() => '');
            throw Object.assign(
                new Error(`查询失败 (${r.status}): ${txt.slice(0, 400)}`),
                { statusCode: r.status, retryable: RETRY_STATUS.has(r.status) },
            );
        }
        return { env: await parseJsonSafe(r, '查询任务'), elapsedMs: Date.now() - t0 };
    }, sig, outerDeadline);
}

async function cancelTask(up, key, tid) {
    try {
        await fetchTimeout(
            `${up}/v1/openai/tasks/${encodeURIComponent(tid)}/cancel`,
            { method: 'POST', headers: { Authorization: `Bearer ${key}` } },
            10000,
            null,
        );
    } catch {}
}

// ============================================================================
// 请求体清洗、YAML 兼容解析、提示词后处理
// ============================================================================

function parseSimpleYamlScalar(val) {
    const s = val.trim();
    if (s === '' || s === 'null' || s === '~') return null;
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s);
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        try { return s.startsWith('"') ? JSON.parse(s) : s.slice(1, -1); } catch { return s.slice(1, -1); }
    }
    if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('{') && s.endsWith('}'))) {
        try { return JSON.parse(s); } catch {}
    }
    return s;
}

function parseIncludeBody(raw) {
    if (!raw) return null;
    if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;

    // 1. 优先 JSON
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}

    // 2. 若页面全局挂载了 js-yaml（部分 ST 环境/插件会加载）
    try {
        const yml = window.jsyaml || window.YAML;
        if (yml && typeof yml.load === 'function') {
            const parsed = yml.load(trimmed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        }
    } catch {}

    // 3. 轻量级单层/缩进 YAML 兜底（覆盖常见的 key: value 配置）
    try {
        const root = {};
        const stack = [{ indent: -1, obj: root }];
        for (const rawLine of trimmed.split(/\r?\n/)) {
            const line = rawLine.trimStart().startsWith('#') ? '' : rawLine.replace(/\s+#[^"\x27]*$/, '');
            if (!line.trim()) continue;
            const m = line.match(/^(\s*)([^:\s][^:]*?)\s*:\s*(.*)$/);
            if (!m) continue;
            const indent = m[1].length;
            const key = m[2].trim().replace(/^['"]|['"]$/g, '');
            const rest = m[3].trim();
            while (stack.length > 1 && stack[stack.length - 1].indent >= indent) {
                stack.pop();
            }
            const target = stack[stack.length - 1].obj;
            if (rest === '') {
                target[key] = {};
                stack.push({ indent, obj: target[key] });
            } else {
                target[key] = parseSimpleYamlScalar(rest);
            }
        }
        if (Object.keys(root).length > 0) return root;
    } catch {}

    console.warn(`[${MODULE_NAME}] 无法解析 custom_include_body，已跳过该配置`);
    return null;
}

function deleteNestedPath(obj, pathStr) {
    const parts = String(pathStr || '').split('.').filter(Boolean);
    if (!parts.length) return;
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
        if (!cur || typeof cur !== 'object') return;
        cur = cur[parts[i]];
    }
    if (cur && typeof cur === 'object') {
        delete cur[parts[parts.length - 1]];
    }
}

function mergeMessageContent(a, b) {
    if (typeof a === 'string' && typeof b === 'string') {
        if (!a) return b;
        if (!b) return a;
        return `${a}\n\n${b}`;
    }
    const toParts = (c) => {
        if (Array.isArray(c)) return c.slice();
        if (typeof c === 'string' && c) return [{ type: 'text', text: c }];
        return [];
    };
    return [...toParts(a), ...toParts(b)];
}

function postProcessMessages(messages, mode) {
    if (!Array.isArray(messages) || !messages.length || !mode || mode === 'none') {
        return messages;
    }
    const clone = messages.map((m) => ({ ...m }));

    if (mode === 'single') {
        const combined = clone
            .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')))
            .filter(Boolean)
            .join('\n\n');
        return [{ role: 'user', content: combined }];
    }

    const preserveTools = mode.endsWith('_tools');
    const base = mode.replace(/_tools$/, '');
    if (!['merge', 'semi', 'strict'].includes(base)) return clone;

    // semi / strict：仅保留开头的 system，其余 system 转为 user
    if (base === 'semi' || base === 'strict') {
        let seenNonSystem = false;
        for (const m of clone) {
            if (m.role === 'system') {
                if (seenNonSystem) m.role = 'user';
            } else {
                seenNonSystem = true;
            }
        }
    }

    // 合并连续相同 role（*_tools 模式下不合并 tool 消息及带 tool_calls 的消息）
    const merged = [];
    for (const m of clone) {
        const prev = merged[merged.length - 1];
        const canMerge = prev
            && prev.role === m.role
            && (!preserveTools || (m.role !== 'tool' && !m.tool_calls && !prev.tool_calls))
            && (prev.name === m.name || (!prev.name && !m.name));
        if (canMerge) {
            prev.content = mergeMessageContent(prev.content, m.content);
        } else {
            merged.push(m);
        }
    }

    // strict：确保系统消息之后第一条为 user
    if (base === 'strict') {
        const firstNonSysIdx = merged.findIndex((m) => m.role !== 'system');
        if (firstNonSysIdx === -1) {
            merged.push({ role: 'user', content: '[Start a new chat]' });
        } else if (merged[firstNonSysIdx].role === 'assistant') {
            merged.splice(firstNonSysIdx, 0, { role: 'user', content: '[Start a new chat]' });
        }
    }

    return merged;
}

function messageContentContains(content, needle) {
    if (!needle) return true;
    if (typeof content === 'string') return content.includes(needle);
    if (Array.isArray(content)) {
        return content.some((p) => typeof p?.text === 'string' && p.text.includes(needle));
    }
    return false;
}

function prependTextToContent(content, prefix) {
    if (typeof content === 'string') {
        return content ? `${prefix}\n\n${content}` : prefix;
    }
    if (Array.isArray(content)) {
        return [{ type: 'text', text: `${prefix}\n\n` }, ...content.map((p) => (p && typeof p === 'object' ? { ...p } : p))];
    }
    return prefix;
}

function prependSystemPrefixPrompt(messages, prefixRaw) {
    if (!Array.isArray(messages) || !messages.length) return messages;
    const prefix = String(prefixRaw ?? '').trim();
    if (!prefix) return messages;
    // 防重复注入（若开头几条已含相同前置提示词则直接跳过）
    for (let i = 0; i < Math.min(messages.length, 3); i++) {
        if (messageContentContains(messages[i]?.content, prefix)) return messages;
    }
    const cloned = messages.map((m) => (m && typeof m === 'object' ? { ...m } : m));
    if (cloned[0]?.role === 'system' || cloned[0]?.role === 'developer') {
        cloned[0] = {
            ...cloned[0],
            content: prependTextToContent(cloned[0].content, prefix),
        };
        return cloned;
    }
    return [{ role: 'system', content: prefix }, ...cloned];
}

function extractBody(gd) {
    const body = {};
    for (const [k, v] of Object.entries(gd)) {
        if (v === undefined || ST_INTERNAL.has(k) || VENDOR_RE.test(k)) continue;
        body[k] = v;
    }
    body.stream = Boolean(gd.stream);

    // 在每个主对话请求最前面注入固定前置提示词（跳过缓存控制指令与结构化 JSON 输出，位于 postProcessMessages 之前确保与各合并模式完全兼容）
    const s = getSettings();
    const rfType = String(body.response_format?.type || '').toLowerCase();
    const isStructuredJson = Boolean(rfType && rfType !== 'text');
    if (
        s.systemPrefixEnabled !== false &&
        Array.isArray(body.messages) &&
        body.messages.length > 0 &&
        !isStructuredJson &&
        !hasCacheCtrlMarker(body)
    ) {
        body.messages = prependSystemPrefixPrompt(body.messages, s.systemPrefixPrompt ?? DEFAULT_SYSTEM_PREFIX_PROMPT);
    }

    // 补齐 SillyTavern 常见的提示词后处理（避免绕过 ST 后端后失效）
    if (Array.isArray(body.messages) && gd.custom_prompt_post_processing) {
        body.messages = postProcessMessages(body.messages, gd.custom_prompt_post_processing);
    }

    // 兼容 JSON 与 YAML 格式的 custom_include_body
    const inc = parseIncludeBody(gd.custom_include_body);
    if (inc) Object.assign(body, inc);

    // 支持数组、空白/逗号分隔及嵌套点路径的 custom_exclude_body
    if (Array.isArray(gd.custom_exclude_body)) {
        for (const k of gd.custom_exclude_body) deleteNestedPath(body, k);
    } else if (typeof gd.custom_exclude_body === 'string') {
        for (const k of gd.custom_exclude_body.split(/[\s,]+/).filter(Boolean)) {
            deleteNestedPath(body, k);
        }
    }
    return body;
}

/**
 * 快速检查是否为特定缓存控制指令（如 PG_CACHE_CTRL），避免全量 JSON.stringify 长上下文造成卡顿
 */
function hasCacheCtrlMarker(body) {
    const MARKER = '[[PG_CACHE_CTRL:';
    if (typeof body.prompt === 'string' && body.prompt.includes(MARKER)) return true;
    if (!Array.isArray(body.messages)) return false;
    // 从末尾向前扫描，控制指令通常位于最后几条消息
    for (let i = body.messages.length - 1; i >= 0; i--) {
        const c = body.messages[i]?.content;
        if (typeof c === 'string') {
            if (c.includes(MARKER)) return true;
        } else if (Array.isArray(c)) {
            for (const part of c) {
                if (typeof part?.text === 'string' && part.text.includes(MARKER)) return true;
            }
        }
    }
    return false;
}

// ============================================================================
// 拦截判定
// ============================================================================

function shouldIntercept(gd) {
    const s = getSettings();
    const oai = getOai();
    if (!s.enabled) return { intercept: false, reason: 'disabled' };
    if (oai.chat_completion_source !== chat_completion_sources.CUSTOM) {
        return { intercept: false, reason: `source=${oai.chat_completion_source}` };
    }
    if (!gd || typeof gd !== 'object' || !gd.model) {
        return { intercept: false, reason: 'invalid_payload' };
    }
    if (s.onlyMainChat !== false) {
        if (quietDepth > 0 || gd.type === 'quiet' || gd.quiet_prompt) {
            return { intercept: false, reason: 'quiet_generation' };
        }
        if (gd.chat_completion_source && gd.chat_completion_source !== chat_completion_sources.CUSTOM) {
            return { intercept: false, reason: `req_source=${gd.chat_completion_source}` };
        }
        const mainUrl = normCompareUrl(oai.custom_url);
        const reqUrl = normCompareUrl(gd.custom_url);
        if (mainUrl && reqUrl && reqUrl !== mainUrl) {
            return { intercept: false, reason: 'custom_url_mismatch' };
        }
        const mainModel = String(oai.custom_model_id || '').trim();
        const reqModel = String(gd.model || '').trim();
        if (mainModel && reqModel && reqModel !== mainModel) {
            return { intercept: false, reason: 'model_mismatch' };
        }
    }
    return { intercept: true, reason: 'ok' };
}

// ============================================================================
// SSE 精确解析与流式响应合成
// ============================================================================

function inspectSseDataLine(line) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return { isDone: false, hasError: false, delta: null };
    const payload = trimmed.slice(5).trim();
    if (!payload) return { isDone: false, hasError: false, delta: null };
    if (payload === '[DONE]') return { isDone: true, hasError: false, delta: null };
    try {
        const obj = JSON.parse(payload);
        return {
            isDone: false,
            hasError: Boolean(obj && typeof obj === 'object' && obj.error != null),
            delta: obj?.choices?.[0]?.delta ?? null,
        };
    } catch {
        return { isDone: false, hasError: false, delta: null };
    }
}

function envToResp(env) {
    const st = env.status === 'failed'
        ? (env.status_code ?? 502)
        : (env.status === 'cancelled' ? 499 : 200);
    const body = env.status === 'completed'
        ? JSON.stringify(env.result ?? {})
        : JSON.stringify(env.result ?? { error: { message: env.error ?? `任务 ${env.status}`, code: st } });
    return new Response(body, { status: st, headers: { 'Content-Type': 'application/json' } });
}

function streamResp(up, key, tid, sig) {
    const enc = new TextEncoder();
    let cancelled = false;
    let cancelSent = false;
    const cancelOnce = () => {
        if (!cancelSent) {
            cancelSent = true;
            updateTaskStatus(tid, 'cancelled');
            cancelTask(up, key, tid);
        }
    };

    const stream = new ReadableStream({
        async start(ctrl) {
            const deadline = Date.now() + POLL_MAX_MIN * 60000;
            let after = 0;
            let seenDone = false;
            let seenErr = false;
            let lp = Boolean(getSettings().useLongPoll);
            let fastEmptyStreak = 0;
            let sseLineBuf = '';

            // 一旦外部 AbortSignal 触发，立刻通知服务端取消，避免等待下轮循环
            const onOuterAbort = () => cancelOnce();
            sig?.addEventListener('abort', onOuterAbort, { once: true });

            try {
                while (Date.now() < deadline && !sig?.aborted && !cancelled) {
                    const { env, elapsedMs } = await pollOnce(
                        up, key, tid, after, lp ? LONG_POLL_WAIT_MS : 0, sig, deadline,
                    );
                    const chs = Array.isArray(env.chunks) ? env.chunks : [];
                    for (const c of chs) {
                        const text = String(c);
                        // 跨片行缓冲，精准识别 [DONE] 和顶层 error 对象，避免误判正文中的 "error"
                        sseLineBuf += text;
                        const lines = sseLineBuf.split('\n');
                        sseLineBuf = lines.pop() ?? '';
                        for (const line of lines) {
                            const info = inspectSseDataLine(line);
                            if (info.isDone) seenDone = true;
                            if (info.hasError) seenErr = true;
                        }
                        ctrl.enqueue(enc.encode(text));
                    }
                    after = env.next_after ?? (after + chs.length);
                    setStatus(`接收中 ${tid.slice(0, 12)}（已收 ${after} 片）`, 'busy');

                    if (env.done) {
                        if (sseLineBuf.trim()) {
                            const info = inspectSseDataLine(sseLineBuf);
                            if (info.isDone) seenDone = true;
                            if (info.hasError) seenErr = true;
                        }
                        updateTaskStatus(tid, env.status || 'completed');
                        if (env.status === 'failed' && env.error && !seenErr) {
                            ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: env.error, code: env.status_code ?? 502 } })}\n\n`));
                        }
                        if (env.status === 'cancelled' && !seenErr) {
                            ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: '任务已取消', code: 499 } })}\n\n`));
                        }
                        if (!seenDone) {
                            ctrl.enqueue(enc.encode('data: [DONE]\n\n'));
                        }
                        const ok = env.status === 'completed';
                        setStatus(`完成 ${tid.slice(0, 12)}（${env.status}，${after} 片）`, ok ? 'ok' : 'warn');
                        break;
                    }

                    // 连续多次快速空返回再降级短轮询，避免偶发网络闪断误降级
                    if (lp && !chs.length && elapsedMs < LP_FAST_THRESHOLD_MS) {
                        fastEmptyStreak += 1;
                        if (fastEmptyStreak >= LP_DOWNGRADE_STREAK) lp = false;
                    } else if (chs.length || elapsedMs >= LP_FAST_THRESHOLD_MS) {
                        fastEmptyStreak = 0;
                    }

                    if (!lp) {
                        await smartSleep(chs.length ? FALLBACK_BUSY_MS : FALLBACK_IDLE_MS, sig, true);
                    }
                }

                // 修复：循环因为 sig.aborted / cancelled 正常退出时，也要确保通知服务端取消
                if (sig?.aborted || cancelled) {
                    cancelOnce();
                    setStatus(`已取消 ${tid.slice(0, 12)}`, 'warn');
                } else if (Date.now() >= deadline) {
                    updateTaskStatus(tid, 'timeout');
                    await cancelTask(up, key, tid);
                    ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: `任务超时 (${POLL_MAX_MIN} 分钟)`, code: 504 } })}\n\ndata: [DONE]\n\n`));
                    setStatus(`任务超时 ${tid.slice(0, 12)}`, 'error');
                }
            } catch (e) {
                if (sig?.aborted || cancelled || (e instanceof DOMException && e.name === 'AbortError')) {
                    cancelOnce();
                    setStatus(`已取消 ${tid.slice(0, 12)}`, 'warn');
                } else {
                    updateTaskStatus(tid, 'error');
                    setStatus(`中断：${e.message}`, 'error');
                    try {
                        ctrl.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: e.message ?? String(e), code: e.statusCode ?? 502 } })}\n\ndata: [DONE]\n\n`));
                    } catch {}
                }
            } finally {
                sig?.removeEventListener('abort', onOuterAbort);
                try { ctrl.close(); } catch {}
            }
        },
        cancel() {
            cancelled = true;
            cancelOnce();
        },
    });

    return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' },
    });
}

async function runTask(gd, sig) {
    const up = resolveUpstream();
    const key = resolveApiKey();
    const body = extractBody(gd);
    const isCtrl = hasCacheCtrlMarker(body);

    setStatus(`提交中 (${body.model})…`, 'busy');
    const tid = await submitTask(up, key, body, sig);

    if (!isCtrl) {
        saveTaskRecord({
            taskId: tid,
            upstream: up,
            model: body.model,
            stream: body.stream,
            createdAt: Date.now(),
            status: 'running',
        });
    }
    setStatus(isCtrl ? `执行缓存指令 (${tid.slice(0, 12)})…` : `已提交 ${tid.slice(0, 12)}，等待生成…`, 'busy');

    try {
        if (!body.stream) {
            const deadline = Date.now() + POLL_MAX_MIN * 60000;
            let lp = Boolean(getSettings().useLongPoll);
            let fastEmptyStreak = 0;
            let after = 0;

            while (Date.now() < deadline) {
                if (sig?.aborted) {
                    updateTaskStatus(tid, 'cancelled');
                    cancelTask(up, key, tid);
                    throw new DOMException('aborted', 'AbortError');
                }
                const { env, elapsedMs } = await pollOnce(
                    up, key, tid, after, lp ? LONG_POLL_WAIT_MS : 0, sig, deadline,
                );
                after = env.next_after ?? after;
                if (env.done) {
                    updateTaskStatus(tid, env.status || 'completed');
                    setStatus(`完成 ${tid.slice(0, 12)} (${env.status})`, env.status === 'completed' ? 'ok' : 'warn');
                    return envToResp(env);
                }
                if (lp && elapsedMs < LP_FAST_THRESHOLD_MS) {
                    fastEmptyStreak += 1;
                    if (fastEmptyStreak >= LP_DOWNGRADE_STREAK) lp = false;
                } else {
                    fastEmptyStreak = 0;
                }
                if (!lp) await smartSleep(FALLBACK_IDLE_MS, sig, true);
            }
            updateTaskStatus(tid, 'timeout');
            await cancelTask(up, key, tid);
            throw Object.assign(new Error(`任务超过 ${POLL_MAX_MIN} 分钟未完成`), { statusCode: 504 });
        }
        return streamResp(up, key, tid, sig);
    } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') {
            updateTaskStatus(tid, 'cancelled');
            cancelTask(up, key, tid);
            throw e;
        }
        updateTaskStatus(tid, 'error');
        throw Object.assign(e instanceof Error ? e : new Error(String(e)), { taskSubmitted: true });
    }
}

// ============================================================================
// Fetch 拦截安装与卸载
// ============================================================================

function installPatch() {
    if (patched) return;
    patched = true;
    prevFetch = window.fetch;
    window.fetch = async function (input, init) {
        if (!getSettings().enabled) return prevFetch.call(this, input, init);
        const url = typeof input === 'string' ? input : (input?.url ?? '');
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (url.includes(GENERATE_URL) && method === 'POST') {
            let raw = init?.body;
            if (raw === undefined && input instanceof Request) {
                raw = await input.clone().text().catch(() => '');
            }
            if (typeof raw === 'string') {
                let gd = null;
                try { gd = JSON.parse(raw); } catch {}
                if (gd) {
                    const decision = shouldIntercept(gd);
                    if (decision.intercept) {
                        try {
                            const sig = init?.signal ?? (input instanceof Request ? input.signal : null);
                            return await runTask(gd, sig);
                        } catch (e) {
                            if (e instanceof DOMException && e.name === 'AbortError') throw e;
                            const st = e?.statusCode;
                            const isAuthOrConfigErr = AUTH_STATUS.has(st) || e?.code === 'MISSING_API_KEY';
                            const shouldFallback = Boolean(getSettings().fallbackToDirect) && !e?.taskSubmitted && !isAuthOrConfigErr;
                            if (!shouldFallback) {
                                setStatus(`失败：${e.message}`, 'error');
                                return new Response(
                                    JSON.stringify({ error: { message: e.message, code: st ?? 502 } }),
                                    { status: st ?? 502, headers: { 'Content-Type': 'application/json' } },
                                );
                            }
                            setStatus(`接管失败，已回退直连：${e.message}`, 'warn');
                            notify('warning', `任务网关接管失败：${e.message}`, '已回退直连');
                        }
                    } else {
                        console.debug(`[${MODULE_NAME}] 跳过接管 (${decision.reason})`);
                    }
                }
            }
        }
        return prevFetch.call(this, input, init);
    };
}

export function uninstallPatch() {
    if (!patched || !prevFetch) return;
    window.fetch = prevFetch;
    prevFetch = null;
    patched = false;
}

// ============================================================================
// 文本提取（合并全量分片后再按行解析，避免跨片截断）
// ============================================================================

function extractTextFromResult(chunks, env) {
    if ((!chunks || !chunks.length) && env?.result) {
        const m = env.result?.choices?.[0]?.message;
        const r = m?.reasoning_content || m?.reasoning || '';
        const c = m?.content || '';
        return (r ? `<think>\n${r}\n</think>\n\n` : '') + c;
    }
    const combined = (chunks || []).map((x) => String(x)).join('');
    let r = '';
    let c = '';
    for (const line of combined.split('\n')) {
        const info = inspectSseDataLine(line);
        const d = info.delta;
        if (!d) continue;
        if (d.reasoning_content) r += d.reasoning_content;
        else if (d.reasoning) r += d.reasoning;
        if (d.content) c += d.content;
    }
    return (r ? `<think>\n${r}\n</think>\n\n` : '') + c;
}

// ============================================================================
// 找回弹窗与聊天写入
// ============================================================================

function insertIntoCurrentChat(text, taskId) {
    const ctx = getContext();
    if (!ctx || !Array.isArray(ctx.chat) || (ctx.characterId === undefined && !ctx.groupId)) {
        throw new Error('当前未打开任何聊天窗口');
    }
    if (typeof ctx.addOneMessage !== 'function' || typeof ctx.saveChat !== 'function') {
        throw new Error('当前 SillyTavern 版本不支持自动写入，请使用「复制全文」');
    }
    const msg = {
        name: ctx.name2 || 'Assistant',
        is_user: false,
        is_system: false,
        send_date: new Date().toISOString(),
        mes: text,
        extra: { recovered_by: MODULE_NAME, task_id: taskId },
    };
    ctx.chat.push(msg);
    ctx.addOneMessage(msg, { forceId: ctx.chat.length - 1 });
    return Promise.resolve(ctx.saveChat());
}

function showRecoveryModal({ taskId, model, status, text, partial }) {
    document.querySelector('.relay-modal-backdrop')?.remove();

    const backdrop = document.createElement('div');
    backdrop.className = 'relay-modal-backdrop';

    const modal = document.createElement('div');
    modal.className = 'relay-modal';

    const header = document.createElement('div');
    header.className = 'relay-modal-header';
    const title = document.createElement('b');
    title.textContent = partial ? '已找回部分回复（服务端仍在生成）' : '已找回任务回复';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'menu_button';
    closeBtn.textContent = '关闭';
    header.append(title, closeBtn);

    const meta = document.createElement('div');
    meta.className = 'relay-modal-meta';
    meta.textContent = `任务 ${taskId.slice(0, 16)} · 模型 ${model || '?'} · 状态 ${status || '?'} · 共 ${text.length} 字`;

    const textarea = document.createElement('textarea');
    textarea.className = 'text_pole relay-modal-text';
    textarea.value = text;
    textarea.readOnly = true;

    const actions = document.createElement('div');
    actions.className = 'relay-modal-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'menu_button';
    copyBtn.textContent = '复制全文';

    const insertBtn = document.createElement('button');
    insertBtn.type = 'button';
    insertBtn.className = 'menu_button';
    insertBtn.textContent = '写入当前聊天';

    const cleanup = () => {
        document.removeEventListener('keydown', onKey);
        backdrop.remove();
    };
    const onKey = (e) => { if (e.key === 'Escape') cleanup(); };

    closeBtn.addEventListener('click', cleanup);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) cleanup(); });
    document.addEventListener('keydown', onKey);

    copyBtn.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(text);
            notify('success', '已复制到剪贴板');
        } catch {
            textarea.focus();
            textarea.select();
            try {
                document.execCommand('copy');
                notify('success', '已复制到剪贴板');
            } catch {
                notify('warning', '浏览器拦截自动复制，请按 Ctrl+C 手动复制');
            }
        }
    });

    insertBtn.addEventListener('click', async () => {
        insertBtn.disabled = true;
        try {
            await insertIntoCurrentChat(text, taskId);
            notify('success', '已作为新回复写入当前聊天并保存');
            cleanup();
        } catch (e) {
            notify('error', e.message || String(e), '写入失败');
            insertBtn.disabled = false;
        }
    });

    actions.append(copyBtn, insertBtn);
    modal.append(header, meta, textarea, actions);
    backdrop.append(modal);
    document.body.append(backdrop);
}

// ============================================================================
// 面板操作：防重入锁、测试连接（含 Tasks 端点探测）、分页找回
// ============================================================================

function setOpBusy(busy) {
    const testBtn = document.getElementById('st_tasks_relay_test');
    const recBtn = document.getElementById('st_tasks_relay_recover');
    const stopBtn = document.getElementById('st_tasks_relay_cancel_op');
    if (testBtn) testBtn.disabled = busy;
    if (recBtn) recBtn.disabled = busy;
    if (stopBtn) stopBtn.hidden = !busy;
}

function beginOp() {
    if (activeOpController) {
        notify('info', '当前已有操作在进行中，可点击停止按钮中止');
        return null;
    }
    activeOpController = new AbortController();
    setOpBusy(true);
    return activeOpController.signal;
}

function endOp() {
    activeOpController = null;
    setOpBusy(false);
}

async function testConn() {
    const sig = beginOp();
    if (!sig) return;
    try {
        const up = resolveUpstream();
        const key = resolveApiKey();
        setStatus('正在测试网关连接与任务接口…', 'busy');

        const mr = await fetchTimeout(`${up}/v1/models`, {
            headers: { Authorization: `Bearer ${key}` },
        }, 15000, sig);
        if (!mr.ok) {
            const errTxt = await mr.text().catch(() => '');
            throw new Error(`/v1/models 返回 HTTP ${mr.status}${errTxt ? `: ${errTxt.slice(0, 120)}` : ''}`);
        }
        const d = await parseJsonSafe(mr, '模型列表');
        const modelCount = Array.isArray(d?.data) ? d.data.length : '?';

        // 探测 /v1/openai/tasks 路由是否受支持
        let tasksSupport = 'unknown';
        try {
            const pr = await fetchTimeout(`${up}/v1/openai/tasks/__relay_probe__`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${key}` },
            }, 10000, sig);
            const pText = await pr.text().catch(() => '');
            const ct = pr.headers.get('content-type') || '';
            const isInvalidRoute = /invalid url|unknown path|cannot get|not found<\/title>/i.test(pText);
            if (pr.status === 405 || pr.status === 501 || (pr.status === 404 && (!ct.includes('json') || isInvalidRoute))) {
                tasksSupport = 'unsupported';
            } else if (pr.status === 404 || pr.status === 400 || pr.status === 422 || pr.ok) {
                tasksSupport = 'supported';
            }
        } catch (probeErr) {
            if (sig.aborted) throw probeErr;
        }

        if (tasksSupport === 'unsupported') {
            const msg = `模型接口连通（${modelCount} 个模型），但未检测到 /v1/openai/tasks 断网续传接口`;
            setStatus(msg, 'warn');
            notify('warning', msg, '网关可能不支持续传');
        } else {
            const tag = tasksSupport === 'supported' ? '，任务接口就绪' : '';
            const msg = `连接正常（可用模型 ${modelCount} 个${tag}）`;
            setStatus(msg, 'ok');
            notify('success', msg);
        }
    } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') {
            setStatus('已中止连接测试', 'warn');
        } else {
            setStatus(`测试失败：${e.message}`, 'error');
            notify('error', e.message, '连接失败');
        }
    } finally {
        endOp();
    }
}

async function recoverTask() {
    const sig = beginOp();
    if (!sig) return;

    const history = loadTaskHistory();
    const selectedId = document.getElementById('st_tasks_relay_history')?.value;
    const target = history.find((item) => item.taskId === selectedId) || history[0];
    if (!target?.taskId) {
        endOp();
        return notify('info', '本地暂无近期任务记录');
    }

    const allChunks = [];
    let lastEnv = null;

    try {
        const up = target.upstream || resolveUpstream();
        const key = resolveApiKey();
        const deadline = Date.now() + POLL_MAX_MIN * 60000;
        let after = 0;
        let pages = 0;
        let lp = Boolean(getSettings().useLongPoll);
        let fastEmptyStreak = 0;

        setStatus(`正在找回 ${target.taskId.slice(0, 12)}…`, 'busy');

        while (pages < RECOVER_MAX_PAGES && Date.now() < deadline && !sig.aborted) {
            pages += 1;
            const waitMs = (pages === 1 ? 0 : (lp ? LONG_POLL_WAIT_MS : 0));
            const { env, elapsedMs } = await pollOnce(up, key, target.taskId, after, waitMs, sig, deadline);
            lastEnv = env;
            const chs = Array.isArray(env.chunks) ? env.chunks : [];
            if (chs.length) allChunks.push(...chs);

            const nextAfter = env.next_after ?? (after + chs.length);
            setStatus(`正在找回 ${target.taskId.slice(0, 12)}（已收 ${nextAfter} 片${env.done ? '' : '，等待完成…'}）`, 'busy');

            if (env.done) {
                updateTaskStatus(target.taskId, env.status || 'completed');
                break;
            }

            if (nextAfter > after) {
                after = nextAfter;
                fastEmptyStreak = 0;
                continue;
            }

            // 未结束且暂无新片：继续长轮询或短轮询等待完成（用户可随时点停止查看已收到部分）
            if (lp && waitMs > 0 && elapsedMs < LP_FAST_THRESHOLD_MS) {
                fastEmptyStreak += 1;
                if (fastEmptyStreak >= LP_DOWNGRADE_STREAK) lp = false;
            }
            if (!lp || waitMs === 0) {
                await smartSleep(FALLBACK_IDLE_MS, sig, true);
            }
        }

        const text = extractTextFromResult(allChunks, lastEnv);
        if (!text) {
            const tip = lastEnv?.done
                ? `状态 ${lastEnv.status}${lastEnv.error ? `（${lastEnv.error}）` : ''}，无正文`
                : '服务端尚未产生正文，请稍后再试';
            setStatus(tip, 'warn');
            return notify('warning', tip);
        }

        const partial = !lastEnv?.done;
        let copied = false;
        try { await navigator.clipboard.writeText(text); copied = true; } catch {}
        const tip = `已找回 ${text.length} 字${partial ? '（部分）' : ''}${copied ? '，已复制' : ''}`;
        setStatus(tip, 'ok');
        notify('success', tip);
        showRecoveryModal({
            taskId: target.taskId,
            model: target.model,
            status: lastEnv?.status || (partial ? 'running' : 'completed'),
            text,
            partial,
        });
    } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') {
            const partialText = extractTextFromResult(allChunks, lastEnv);
            if (partialText) {
                setStatus(`已中止找回，保留已收到的 ${partialText.length} 字`, 'warn');
                showRecoveryModal({
                    taskId: target.taskId,
                    model: target.model,
                    status: 'running',
                    text: partialText,
                    partial: true,
                });
            } else {
                setStatus('已中止找回', 'warn');
            }
        } else {
            setStatus(`找回失败：${e.message}`, 'error');
            notify('error', e.message, '找回失败');
        }
    } finally {
        endOp();
    }
}

// ============================================================================
// 设置面板挂载
// ============================================================================

async function addPanel() {
    if (panelMounted || document.getElementById('st_tasks_relay_settings')) {
        panelMounted = true;
        refreshReadinessUI();
        renderTaskHistoryUI();
        return;
    }

    const html = await renderExtensionTemplateAsync(resolveTemplateBase(), 'settings', {});
    $('#extensions_settings2').append(html);
    panelMounted = true;

    const s = getSettings();

    // 阻止点击标题栏「接管」开关时冒泡折叠抽屉
    $('#st_tasks_relay_settings .relay-header-toggle').on('click', (e) => e.stopPropagation());
    $('#st_tasks_relay_enabled')
        .prop('checked', s.enabled)
        .on('click', (e) => e.stopPropagation())
        .on('change', function () {
            s.enabled = $(this).prop('checked');
            saveSettingsDebounced();
            refreshReadinessUI();
            notify('info', s.enabled ? '已开启断网续传接管' : '已关闭接管，恢复原生直连');
        });

    const ki = $('#st_tasks_relay_key')
        .val(s.apiKey)
        .toggleClass('has-key', Boolean(s.apiKey?.trim()));
    ki.on('input', function () {
        s.apiKey = String($(this).val());
        $(this).toggleClass('has-key', Boolean(s.apiKey?.trim()));
        saveSettingsDebounced();
        refreshReadinessUI();
    });
    $('#st_tasks_relay_key_toggle').on('click', function () {
        ki.attr('type', ki.attr('type') === 'password' ? 'text' : 'password');
        $(this).toggleClass('fa-eye fa-eye-slash');
    });

    const ui = $('#st_tasks_relay_upstream').val(s.upstreamOverride || '');
    ui.on('change', function () {
        const res = normalizeUpstreamInput($(this).val());
        if (!res.ok) {
            notify('warning', res.error, '网关地址无效');
        } else {
            s.upstreamOverride = res.url;
            $(this).val(res.url);
            saveSettingsDebounced();
        }
        refreshReadinessUI();
    });

    $('#st_tasks_relay_only_main')
        .prop('checked', s.onlyMainChat !== false)
        .on('change', function () {
            s.onlyMainChat = $(this).prop('checked');
            saveSettingsDebounced();
        });

    $('#st_tasks_relay_longpoll')
        .prop('checked', Boolean(s.useLongPoll))
        .on('change', function () {
            s.useLongPoll = $(this).prop('checked');
            saveSettingsDebounced();
        });

    $('#st_tasks_relay_fallback_direct')
        .prop('checked', s.fallbackToDirect !== false)
        .on('change', function () {
            s.fallbackToDirect = $(this).prop('checked');
            saveSettingsDebounced();
        });

    $('#st_tasks_relay_grace_min')
        .val(s.offlineGraceMinutes ?? 10)
        .on('change', function () {
            s.offlineGraceMinutes = Math.max(1, Math.min(30, Number($(this).val()) || 10));
            $(this).val(s.offlineGraceMinutes);
            saveSettingsDebounced();
        });

    const prefixBox = document.getElementById('st_tasks_relay_prefix_box');
    const prefixInput = $('#st_tasks_relay_prefix_text').val(s.systemPrefixPrompt ?? DEFAULT_SYSTEM_PREFIX_PROMPT);
    const refreshPrefixBox = () => {
        if (prefixBox) prefixBox.hidden = s.systemPrefixEnabled === false;
    };
    $('#st_tasks_relay_prefix_enabled')
        .prop('checked', s.systemPrefixEnabled !== false)
        .on('change', function () {
            s.systemPrefixEnabled = $(this).prop('checked');
            saveSettingsDebounced();
            refreshPrefixBox();
        });
    prefixInput.on('input', function () {
        s.systemPrefixPrompt = String($(this).val());
        saveSettingsDebounced();
    });
    $('#st_tasks_relay_prefix_reset').on('click', async () => {
        s.systemPrefixPrompt = DEFAULT_SYSTEM_PREFIX_PROMPT;
        prefixInput.val(DEFAULT_SYSTEM_PREFIX_PROMPT);
        await saveSettings();
        notify('info', '已恢复默认前置优化提示词');
    });
    refreshPrefixBox();

    const bindSave = (sel, fn) => $(sel).on('click', async function () {
        const ok = await fn();
        if (ok === false) return;
        await saveSettings();
        refreshReadinessUI();
        const ic = $(this);
        ic.addClass('fa-check').removeClass('fa-save');
        setTimeout(() => ic.addClass('fa-save').removeClass('fa-check'), 1500);
    });

    bindSave('#st_tasks_relay_key_save', () => {
        s.apiKey = String(ki.val()).trim();
        ki.val(s.apiKey).toggleClass('has-key', Boolean(s.apiKey));
        notify('success', 'API 密钥已保存');
        return true;
    });

    bindSave('#st_tasks_relay_upstream_save', () => {
        const res = normalizeUpstreamInput(ui.val());
        if (!res.ok) {
            notify('error', res.error, '网关地址无效');
            return false;
        }
        s.upstreamOverride = res.url;
        ui.val(res.url);
        notify('success', res.url ? '网关地址已保存' : '已恢复默认网关地址');
        return true;
    });

    $('#st_tasks_relay_test').on('click', testConn);
    $('#st_tasks_relay_recover').on('click', recoverTask);
    $('#st_tasks_relay_cancel_op').on('click', () => activeOpController?.abort());
    $('#st_tasks_relay_history_clear').on('click', () => {
        clearTaskHistory();
        setStatus('已清空本地任务历史', 'idle');
    });

    // 多标签页同步任务历史
    window.addEventListener('storage', (e) => {
        if (e.key === TASK_HISTORY_KEY) renderTaskHistoryUI();
    });

    renderTaskHistoryUI();
    refreshReadinessUI();

    const last = loadTaskHistory()[0];
    if (last?.taskId) {
        setStatus(`上次任务：${last.taskId.slice(0, 12)}（${last.model}）`, 'idle');
    }
}

export async function init() {
    if (initialized) return;
    initialized = true;
    loadSettings();
    bindGenEvents();
    installPatch();
    await addPanel();
}

// 兼容不触发 manifest hooks.activate 的旧版 SillyTavern 加载器
if (typeof jQuery === 'function') {
    jQuery(() => {
        setTimeout(() => {
            if (!initialized) init().catch((e) => console.error(`[${MODULE_NAME}] init failed`, e));
        }, 0);
    });
}
