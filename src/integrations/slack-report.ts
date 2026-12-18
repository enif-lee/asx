import { listAccounts } from '../store/accounts.js';
import { loadIntegrations, updateSlackMeta } from '../store/integrations.js';
import { DEFAULT_SLACK_TITLE_TEMPLATE, loadSettings, type SlackChartEstimate } from '../store/settings.js';
import { readUsageHistory, type StatsDb } from '../store/sqlite.js';
import type { EstimateMode } from '../ui/usage-chart.js';
import { renderChartPng } from '../ui/usage-chart-pixel.js';
import {
  amountLabel,
  formatDeviation,
  formatResetExpiry,
  paceFor,
  primaryLabel,
  representativeWindow,
  resetCouponUrgency,
  type UsageLevel,
} from '../usage-pace.js';

const SLACK_API = 'https://slack.com/api';

export interface SlackAuthTestResult {
  ok: boolean;
  team?: string;
  user?: string;
  teamId?: string;
  botId?: string;
  error?: string;
}

export interface SlackChannelSummary {
  id: string;
  name: string;
  isPrivate: boolean;
  isMember: boolean;
}

export interface SlackReportSendResult {
  ok: boolean;
  channelId: string;
  accountCount: number;
  imageAttached: boolean;
  messageTs?: string;
  fileId?: string;
  warning?: string;
  error?: string;
}

function levelEmoji(level: UsageLevel | undefined): string {
  switch (level) {
    case 'ok':
      return ':large_green_circle:';
    case 'warn':
      return ':large_yellow_circle:';
    case 'danger':
      return ':red_circle:';
    default:
      return ':white_circle:';
  }
}

function formatCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatResetShort(resetsAt: string | null, now: number): string {
  if (!resetsAt) return '';
  const diff = Date.parse(resetsAt) - now;
  if (!Number.isFinite(diff) || diff <= 0) return 'now';
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ${mins % 60}m`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

export function localDateKey(ts = Date.now()): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function localDateTimeLabel(ts = Date.now()): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export async function testSlackAuth(
  tokenOverride?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SlackAuthTestResult> {
  const token = tokenOverride?.trim() || loadIntegrations().slack.botToken?.trim();
  if (!token) return { ok: false, error: 'Slack Bot Token is not configured' };

  const res = await fetchImpl(`${SLACK_API}/auth.test`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || !json.ok) {
    return { ok: false, error: String(json.error || `HTTP ${res.status}`) };
  }
  const team = typeof json.team === 'string' ? json.team : undefined;
  const user = typeof json.user === 'string' ? json.user : undefined;
  if (!tokenOverride) {
    updateSlackMeta({ teamName: team ?? null, botName: user ?? null });
  }
  return {
    ok: true,
    team,
    user,
    teamId: typeof json.team_id === 'string' ? json.team_id : undefined,
    botId: typeof json.bot_id === 'string' ? json.bot_id : undefined,
  };
}

export async function listSlackChannels(fetchImpl: typeof fetch = fetch): Promise<SlackChannelSummary[]> {
  const token = loadIntegrations().slack.botToken?.trim();
  if (!token) throw new Error('Slack Bot Token is not configured');

  const channels: SlackChannelSummary[] = [];
  let cursor = '';
  for (let page = 0; page < 3; page++) {
    const url = new URL(`${SLACK_API}/conversations.list`);
    url.searchParams.set('types', 'public_channel,private_channel');
    url.searchParams.set('exclude_archived', 'true');
    url.searchParams.set('limit', '200');
    if (cursor) url.searchParams.set('cursor', cursor);

    const res = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok || !json.ok) {
      const code = String(json.error || `HTTP ${res.status}`);
      if (code === 'missing_scope') {
        throw new Error('Slack token lacks channels:read/groups:read scope. Enter a Channel ID (e.g. C0123456789) manually.');
      }
      throw new Error(`Slack conversations.list failed: ${code}`);
    }
    const list = Array.isArray(json.channels) ? json.channels : [];
    for (const c of list) {
      if (typeof c?.id !== 'string' || typeof c?.name !== 'string') continue;
      channels.push({
        id: c.id,
        name: c.name,
        isPrivate: Boolean(c.is_private),
        isMember: Boolean(c.is_member),
      });
    }
    const nextCursor = json.response_metadata?.next_cursor;
    if (typeof nextCursor === 'string' && nextCursor) cursor = nextCursor;
    else break;
  }

  channels.sort((a, b) => Number(b.isMember) - Number(a.isMember) || a.name.localeCompare(b.name));
  return channels;
}

function escapeSlackMrkdwn(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function sanitizeInlineCode(s: string): string {
  return escapeSlackMrkdwn(s.replace(/[`\r\n]+/g, ' ').trim());
}

function clampChartRangeHours(value: number): number {
  if (!Number.isFinite(value)) return 24;
  return Math.min(168, Math.max(1, Math.round(value)));
}

export interface SlackReportBuildOptions {
  accounts?: string[] | null;
  attachImage?: boolean;
  chartRangeHours?: number;
  chartEstimate?: SlackChartEstimate;
  botUsername?: string;
  botIconUrl?: string;
  botIconEmoji?: string;
  titleTemplate?: string;
  showSummaryStats?: boolean;
  showTokenStats?: boolean;
  showPace?: boolean;
  showWindowReset?: boolean;
  showResetCouponExpiry?: boolean;
  showErrors?: boolean;
  now?: number;
}

export interface SlackReportPreview {
  botUsername: string;
  botIconUrl: string;
  botIconEmoji: string;
  title: string;
  summaryLine: string | null;
  lines: string[];
  hasChart: boolean;
}

function normalizeEmojiShortcode(raw: string): string {
  const cleaned = raw.trim().replace(/^:+|:+$/g, '').replace(/[^a-zA-Z0-9_+-]/g, '');
  return cleaned ? `:${cleaned}:` : '';
}

function normalizeHttpsUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' && u.host ? u.toString() : '';
  } catch {
    return '';
  }
}

export function renderSlackReportTitle(template: string | undefined, now = Date.now()): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const datetime = `${date} ${time}`;
  const apply = (tpl: string) =>
    tpl
      .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) => {
        switch (key.toLowerCase()) {
          case 'date':
            return date;
          case 'time':
            return time;
          case 'datetime':
            return datetime;
          default:
            return match;
        }
      })
      .replace(/\s+/g, ' ')
      .trim();
  const raw = template?.trim() || DEFAULT_SLACK_TITLE_TEMPLATE;
  const rendered = apply(raw) || apply(DEFAULT_SLACK_TITLE_TEMPLATE);
  return rendered.slice(0, 150);
}

export function buildDailyReportPayload(
  db: StatsDb,
  options: SlackReportBuildOptions = {},
): {
  text: string;
  blocks: Array<Record<string, unknown>>;
  accountNames: string[];
  chartPng: Buffer | null;
  chartError?: string;
  identity: { username?: string; icon_url?: string; icon_emoji?: string };
  preview: SlackReportPreview;
} {
  const now = options.now ?? Date.now();
  const settings = loadSettings();
  const reportCfg = settings.automations.slackReport;
  const filterAccounts = options.accounts !== undefined ? options.accounts : reportCfg.accounts;
  const attachImage = options.attachImage ?? reportCfg.attachImage;
  const chartRangeHours = clampChartRangeHours(options.chartRangeHours ?? reportCfg.chartRangeHours);
  const chartEstimate = options.chartEstimate ?? reportCfg.chartEstimate;
  const showSummaryStats = options.showSummaryStats ?? reportCfg.showSummaryStats;
  const showTokenStats = options.showTokenStats ?? reportCfg.showTokenStats;
  const showPace = options.showPace ?? reportCfg.showPace;
  const showWindowReset = options.showWindowReset ?? reportCfg.showWindowReset;
  const showResetCouponExpiry = options.showResetCouponExpiry ?? reportCfg.showResetCouponExpiry;
  const showErrors = options.showErrors ?? reportCfg.showErrors;

  const botUsername = (options.botUsername ?? reportCfg.botUsername).trim();
  const botIconUrl = normalizeHttpsUrl(options.botIconUrl ?? reportCfg.botIconUrl);
  const botIconEmoji = normalizeEmojiShortcode(options.botIconEmoji ?? reportCfg.botIconEmoji);
  const identity: { username?: string; icon_url?: string; icon_emoji?: string } = {};
  if (botUsername) identity.username = botUsername;
  if (botIconUrl) identity.icon_url = botIconUrl;
  else if (botIconEmoji) identity.icon_emoji = botIconEmoji;

  let accounts = listAccounts().filter((a) => !a.disabled);
  if (filterAccounts !== null) {
    const allowed = new Set(filterAccounts);
    accounts = accounts.filter((a) => allowed.has(a.name));
  }
  const order = settings.dashboard.accountOrder;
  const rank = new Map(order.map((n, i) => [n, i]));
  accounts.sort((a, b) => (rank.get(a.name) ?? order.length) - (rank.get(b.name) ?? order.length) || a.name.localeCompare(b.name));

  const tokenWindows = showSummaryStats || showTokenStats ? db.getAccountTokenWindows(now).windows.daily : {};
  let totalReq24h = 0;
  let totalTok24h = 0;

  const accountLines: string[] = [];
  for (const a of accounts) {
    const quotas = db.getQuotas(a.name);
    const poll = db.getPollState(a.name);
    const headline = representativeWindow(quotas, now);
    const icon = levelEmoji(headline?.level);

    const primaryWindows = quotas.filter((q) => !amountLabel.test(q.windowLabel) && primaryLabel.test(q.windowLabel));
    const displayWindows = primaryWindows.length > 0 ? primaryWindows : quotas.filter((q) => !amountLabel.test(q.windowLabel)).slice(0, 3);

    const winParts = displayWindows.map((w) => {
      const p = paceFor(w, now);
      const meta: string[] = [];
      if (showPace && p.deviation != null) meta.push(formatDeviation(p.deviation));
      if (showWindowReset) {
        const reset = formatResetShort(w.resetsAt, now);
        if (reset) meta.push(`↻ ${reset}`);
      }
      return `${w.windowLabel} *${Math.round(w.usedPct)}%*${meta.length ? ` (${meta.join(', ')})` : ''}`;
    });

    const tok = tokenWindows[a.name];
    if (tok) {
      totalReq24h += tok.requests;
      totalTok24h += tok.input + tok.output;
    }
    const tokPart =
      showTokenStats && tok && tok.requests > 0
        ? ` · 24h: ${formatCompact(tok.requests)} req / ${formatCompact(tok.input + tok.output)} tok`
        : '';

    // Inline nearest reset-coupon expiration at the right edge of the account row (never a separate line)
    let couponInline = '';
    if (showResetCouponExpiry && poll?.resets?.length) {
      const active = poll.resets
        .map((c) => ({ coupon: c, expMs: c.expiresAt ? Date.parse(c.expiresAt) : NaN }))
        .filter((x) => x.coupon.remaining > 0 && !/\(paused\)/i.test(x.coupon.label) && Number.isFinite(x.expMs) && x.expMs > now)
        .sort((x, y) => x.expMs - y.expMs);
      if (active.length > 0) {
        const nearest = active[0]!;
        const sameBatchCount = active
          .filter((x) => Math.abs(x.expMs - nearest.expMs) <= 60_000)
          .reduce((sum, x) => sum + x.coupon.remaining, 0);
        const urgency = resetCouponUrgency(nearest.coupon, now);
        const badge = urgency === 'urgent' ? '🚨 ' : urgency === 'soon' ? '⚠️ ' : '🎟️ ';
        const countSuffix = sameBatchCount > 1 ? ` ×${sameBatchCount}` : '';
        couponInline = ` · ${badge}reset ${formatResetExpiry(nearest.coupon.expiresAt, now)}${countSuffix}`;
      }
    }

    const errStr =
      showErrors && poll?.lastError
        ? ` · Error: \`${sanitizeInlineCode(poll.lastError.slice(0, 100))}\``
        : '';

    const body = winParts.length > 0 ? winParts.join(' · ') : '_no quota data_';
    accountLines.push(`${icon} *${a.name}* \`${a.provider}\` — ${body}${tokPart}${couponInline}${errStr}`);
  }

  const title = renderSlackReportTitle(options.titleTemplate ?? reportCfg.titleTemplate, now);
  const summaryLine = showSummaryStats
    ? `*${accounts.length}* account${accounts.length === 1 ? '' : 's'} · 24h total: *${formatCompact(totalReq24h)}* requests / *${formatCompact(totalTok24h)}* tokens`
    : null;

  const blocks: Array<Record<string, unknown>> = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: title,
        emoji: true,
      },
    },
  ];
  if (summaryLine) {
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: summaryLine }],
    });
  }
  blocks.push({ type: 'divider' });

  if (accountLines.length === 0) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: '_No matching enabled accounts._' },
    });
  } else {
    // Chunk into mrkdwn sections under Slack's 3000-char section limit
    let chunk = '';
    for (const line of accountLines) {
      if (chunk && chunk.length + line.length + 1 > 2700) {
        blocks.push({ type: 'section', text: { type: 'mrkdwn', text: chunk } });
        chunk = line;
      } else {
        chunk = chunk ? `${chunk}\n${line}` : line;
      }
    }
    if (chunk) {
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: chunk } });
    }
  }

  const accountNames = accounts.map((a) => a.name);
  let chartPng: Buffer | null = null;
  let chartError: string | undefined;
  const estimateMode: EstimateMode | undefined = chartEstimate === 'none' ? undefined : chartEstimate;
  if (attachImage && accountNames.length > 0) {
    try {
      const from = now - chartRangeHours * 3600_000;
      const points = readUsageHistory(db.db, {
        from,
        to: now,
        accounts: accountNames,
        includeLatestQuotas: true,
      });
      if (points.length > 0) {
        const rendered = renderChartPng(points, from, now, 110, 22, {
          showValues: true,
          estimate: estimateMode,
        });
        if (rendered) chartPng = rendered.png;
      }
    } catch (err: any) {
      chartError = err?.message ?? String(err);
    }
  }

  const text = `${title} — ${accounts.length} account(s)`;
  const fallbackBotName = (() => {
    try {
      return loadIntegrations().slack.botName || 'ASX';
    } catch {
      return 'ASX';
    }
  })();
  return {
    text,
    blocks,
    accountNames,
    chartPng,
    ...(chartError ? { chartError } : {}),
    identity,
    preview: {
      botUsername: botUsername || fallbackBotName,
      botIconUrl,
      botIconEmoji: botIconUrl ? '' : botIconEmoji,
      title,
      summaryLine,
      lines: accountLines,
      hasChart: Boolean(chartPng),
    },
  };
}

export async function uploadSlackPng(
  botToken: string,
  png: Buffer,
  opts: { filename: string; title: string; channelId?: string; threadTs?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ fileId: string }> {
  // Step 1: request external upload URL
  const step1 = await fetchImpl(`${SLACK_API}/files.getUploadURLExternal`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${botToken}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      filename: opts.filename,
      length: String(png.byteLength),
    }),
  });
  const step1Json = (await step1.json().catch(() => ({}))) as Record<string, any>;
  if (!step1.ok || !step1Json.ok || typeof step1Json.upload_url !== 'string' || typeof step1Json.file_id !== 'string') {
    throw new Error(`files.getUploadURLExternal failed: ${step1Json.error || `HTTP ${step1.status}`}`);
  }

  // Step 2: upload raw PNG bytes to pre-signed URL
  const step2 = await fetchImpl(step1Json.upload_url, {
    method: 'POST',
    headers: { 'content-type': 'image/png' },
    body: new Uint8Array(png),
  });
  if (!step2.ok) {
    throw new Error(`Slack file binary upload failed: HTTP ${step2.status}`);
  }

  // Step 3: complete upload. Omitting channel_id keeps the file private so it can be
  // embedded via Block Kit `slack_file` inside `chat.postMessage` (preserving custom bot username & icon).
  const completePayload: Record<string, unknown> = {
    files: [{ id: step1Json.file_id, title: opts.title }],
  };
  if (opts.channelId) completePayload.channel_id = opts.channelId;
  if (opts.threadTs) completePayload.thread_ts = opts.threadTs;

  const step3 = await fetchImpl(`${SLACK_API}/files.completeUploadExternal`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${botToken}`,
      'content-type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(completePayload),
  });
  const step3Json = (await step3.json().catch(() => ({}))) as Record<string, any>;
  if (!step3.ok || !step3Json.ok) {
    throw new Error(`files.completeUploadExternal failed: ${step3Json.error || `HTTP ${step3.status}`}`);
  }

  return { fileId: step1Json.file_id };
}

async function postSlackMessageWithFileRetry(
  botToken: string,
  payload: Record<string, unknown>,
  hasSlackFileBlock: boolean,
  fetchImpl: typeof fetch,
  retryDelaysMs: readonly number[],
): Promise<{ ok: boolean; json: Record<string, any>; status: number }> {
  const attempts = hasSlackFileBlock ? retryDelaysMs.length + 1 : 1;
  let lastStatus = 0;
  let lastJson: Record<string, any> = {};

  for (let i = 0; i < attempts; i++) {
    if (i > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[i - 1]!));
    }
    const res = await fetchImpl(`${SLACK_API}/chat.postMessage`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${botToken}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(payload),
    });
    lastStatus = res.status;
    lastJson = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (res.ok && lastJson.ok) {
      return { ok: true, json: lastJson, status: res.status };
    }
    // Slack processes uploaded external files asynchronously; brief invalid_blocks can occur right after completeUploadExternal
    const retryable = hasSlackFileBlock && lastJson.error === 'invalid_blocks' && i < attempts - 1;
    if (!retryable) break;
  }

  return { ok: false, json: lastJson, status: lastStatus };
}

export async function sendSlackDailyReport(
  db: StatsDb,
  options: SlackReportBuildOptions & {
    channelId?: string;
    runKey?: string;
    fetchImpl?: typeof fetch;
    recordRun?: boolean;
    fileRetryDelaysMs?: readonly number[];
  } = {},
): Promise<SlackReportSendResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const retryDelaysMs = options.fileRetryDelaysMs ?? [500, 1000, 1500];
  const now = options.now ?? Date.now();
  const cfg = loadSettings().automations.slackReport;
  const channelId = (options.channelId ?? cfg.channelId).trim();
  const attachImage = options.attachImage ?? cfg.attachImage;
  const chartRangeHours = clampChartRangeHours(options.chartRangeHours ?? cfg.chartRangeHours);
  const runKey = options.runKey ?? `manual:${now}`;
  const botToken = loadIntegrations().slack.botToken?.trim();

  const record = (status: 'ok' | 'error', msg: string) => {
    if (options.recordRun !== false) {
      db.recordAutomationRun('slack', runKey, status, msg, now);
    }
  };

  if (!botToken) {
    const error = 'Slack Bot Token is not configured';
    record('error', error);
    return { ok: false, channelId, accountCount: 0, imageAttached: false, error };
  }
  if (!channelId) {
    const error = 'Slack Channel ID is not configured';
    record('error', error);
    return { ok: false, channelId, accountCount: 0, imageAttached: false, error };
  }

  let accountCount = 0;
  try {
    const payload = buildDailyReportPayload(db, {
      ...options,
      attachImage,
      chartRangeHours,
      now,
    });
    accountCount = payload.accountNames.length;

    let imageAttached = false;
    let fileId: string | undefined;
    let warning: string | undefined = payload.chartError
      ? `Chart render failed: ${payload.chartError}`
      : undefined;

    const blocksWithImage = [...payload.blocks];
    if (attachImage && !warning) {
      if (payload.chartPng) {
        try {
          const chartTitle = `ASX Usage Chart (last ${chartRangeHours}h)`;
          // Upload privately (without channel_id) and embed via Block Kit `slack_file` inside chat.postMessage
          // so the chart image inherits the custom bot username & icon instead of posting as the default App bot.
          const uploaded = await uploadSlackPng(
            botToken,
            payload.chartPng,
            {
              filename: `asx-usage-${localDateKey(now)}.png`,
              title: chartTitle,
            },
            fetchImpl,
          );
          fileId = uploaded.fileId;
          blocksWithImage.push({
            type: 'image',
            title: { type: 'plain_text', text: chartTitle },
            alt_text: chartTitle,
            slack_file: { id: uploaded.fileId },
          });
          imageAttached = true;
        } catch (err: any) {
          warning = err?.message ?? String(err);
        }
      } else {
        warning = 'No usage history points available in chart range; sent text report only';
      }
    }

    let post = await postSlackMessageWithFileRetry(
      botToken,
      {
        channel: channelId,
        text: payload.text,
        blocks: blocksWithImage,
        ...payload.identity,
      },
      imageAttached,
      fetchImpl,
      retryDelaysMs,
    );

    const formatSlackErr = (json: Record<string, any>, status: number) => {
      const code = String(json.error || `HTTP ${status}`);
      const detail = Array.isArray(json.response_metadata?.messages) && json.response_metadata.messages[0]
        ? ` (${String(json.response_metadata.messages[0])})`
        : '';
      return `${code}${detail}`;
    };

    // Only fall back to text-only when Slack specifically rejected the embedded slack_file block
    const blockRejected =
      post.json.error === 'invalid_blocks' || post.json.error === 'invalid_arguments';
    if (!post.ok && imageAttached && blockRejected) {
      const embedErr = formatSlackErr(post.json, post.status);
      imageAttached = false;
      fileId = undefined;
      warning = `Embedded chart failed (${embedErr}); sent text report only`;
      post = await postSlackMessageWithFileRetry(
        botToken,
        {
          channel: channelId,
          text: payload.text,
          blocks: payload.blocks,
          ...payload.identity,
        },
        false,
        fetchImpl,
        retryDelaysMs,
      );
    }

    if (!post.ok) {
      const error = `Slack chat.postMessage failed: ${formatSlackErr(post.json, post.status)}`;
      record('error', error);
      return { ok: false, channelId, accountCount, imageAttached: false, error };
    }

    const resolvedChannelId =
      typeof post.json.channel === 'string' && post.json.channel ? post.json.channel : channelId;
    const messageTs = typeof post.json.ts === 'string' ? post.json.ts : undefined;

    const summary = warning
      ? `sent to ${resolvedChannelId} (${accountCount} accounts; chart skipped: ${warning})`
      : `sent to ${resolvedChannelId} (${accountCount} accounts${imageAttached ? ', with chart PNG' : ''})`;
    record('ok', summary);

    return {
      ok: true,
      channelId: resolvedChannelId,
      accountCount,
      imageAttached,
      messageTs,
      fileId,
      warning,
    };
  } catch (err: any) {
    const error = err?.message ?? String(err);
    record('error', error);
    return { ok: false, channelId, accountCount, imageAttached: false, error };
  }
}
