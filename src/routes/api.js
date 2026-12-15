import { badRequest, forbidden, jsonResponse, notFound } from "../lib/response.js";
import {
  canWriteAdmin,
  canWriteFellowship,
  getCurrentUser,
  refreshSessionUser,
} from "../lib/auth.js";
import {
  ensureCeremonyDates,
  getActiveCeremonyId,
  getCeremony,
  getCeremonyDatePreset,
  listCeremonyTallyDates,
  listAllItemsByCeremony,
  listCeremonies,
  areFellowshipTargetsLocked,
  isEditableScheduledTallyDate,
  setActiveCeremonyId,
  updateCeremonyDates,
} from "../services/ceremonies.js";
import {
  listFellowships,
  listAllFellowships,
  setFellowshipEnabled,
  getFellowshipByName,
} from "../services/fellowships.js";
import {
  getPreviousCumulativeValue,
  listTallies,
  upsertTally,
} from "../services/tallies.js";
import {
  listFellowshipTargets,
  listSummaryTargetOverrides,
  upsertFellowshipTarget,
  upsertSummaryTargetOverride,
} from "../services/targets.js";
import {
  REPORT_SEND_TIME,
  getReportSettings,
  listReportHistory,
  updateReportSettings,
} from "../services/reports.js";
import { generateSummaryPdf } from "../services/pdf.js";
import { runManualReport, runReportThroughDate } from "../services/report-sender.js";
import { syncFellowships } from "../services/master-sync.js";
import { todayISO } from "../lib/dates.js";

function formatDownloadDate(isoDate) {
  const [, month, day] = isoDate.split("-").map(Number);
  return `${month}.${day}`;
}

function summaryPdfFileName(ceremony) {
  return `${formatDownloadDate(todayISO())}【第${ceremony.nextNumber}回${ceremony.name}】集計表.pdf`;
}

function contentDispositionForPdf(filename) {
  return `inline; filename="summary.pdf"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

async function readJsonBody(request) {
  const limit = 16 * 1024;
  if (Number(request.headers.get("content-length")) > limit) {
    throw new RangeError("Request body is too large");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new SyntaxError("JSON body required");
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new RangeError("Request body is too large");
    }
    body += decoder.decode(value, { stream: true });
  }
  const parsed = JSON.parse(body + decoder.decode());
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SyntaxError("JSON object required");
  }
  return parsed;
}

async function readBootstrap(env) {
  const [fellowships, ceremonies, itemsByCeremony] = await Promise.all([
    listFellowships(env.DB),
    listCeremonies(env.DB),
    listAllItemsByCeremony(env.DB),
  ]);
  let activeId = await getActiveCeremonyId(env.DB);
  if (!activeId && ceremonies.length) {
    activeId = ceremonies[0].id;
    await setActiveCeremonyId(env.DB, activeId);
  }
  const normalizedCeremonies = [];
  for (const ceremony of ceremonies) {
    const normalized = await ensureCeremonyDates(env.DB, ceremony);
    normalizedCeremonies.push({ ...normalized, items: itemsByCeremony.get(ceremony.id) || [] });
  }
  const activeData = await readCeremonyData(env, activeId);
  const [reportSettings, reportHistory] = await Promise.all([
    getReportSettings(env.DB),
    listReportHistory(env.DB, 20),
  ]);
  return {
    activeCeremonyId: activeId,
    fellowships,
    ceremonies: normalizedCeremonies,
    activeCeremonyData: activeData,
    reportSettings,
    reportHistory,
  };
}

async function readCeremonyData(env, ceremonyId) {
  if (!ceremonyId) {
    return { tallies: [], fellowshipTargets: [], summaryOverrides: [], tallyDates: [] };
  }
  const [tallies, fellowshipTargets, summaryOverrides, tallyDates] = await Promise.all([
    listTallies(env.DB, ceremonyId),
    listFellowshipTargets(env.DB, ceremonyId),
    listSummaryTargetOverrides(env.DB, ceremonyId),
    listCeremonyTallyDates(env.DB, ceremonyId),
  ]);
  return { ceremonyId, tallies, fellowshipTargets, summaryOverrides, tallyDates };
}

async function handleMe(request, env) {
  const refreshed = await refreshSessionUser(request, env);
  if (refreshed?.user) {
    const headers = refreshed.cookie ? { "set-cookie": refreshed.cookie } : {};
    return jsonResponse(refreshed.user, { headers });
  }
  return jsonResponse(getCurrentUser(request));
}

async function handleBootstrap(request, env) {
  const data = await readBootstrap(env);
  const refreshed = await refreshSessionUser(request, env);
  const user = refreshed?.user || getCurrentUser(request);
  const headers = refreshed?.cookie ? { "set-cookie": refreshed.cookie } : {};
  return jsonResponse({ user, ...data }, { headers });
}

async function handleActiveCeremony(request, env) {
  if (!canWriteAdmin(request)) return forbidden();
  const body = await readJsonBody(request);
  const ceremonyId = Number(body.ceremonyId);
  if (!ceremonyId) {
    return badRequest("ceremonyId required");
  }
  const ceremony = await getCeremony(env.DB, ceremonyId);
  if (!ceremony) {
    return notFound();
  }
  await setActiveCeremonyId(env.DB, ceremonyId);
  const ensuredCeremony = await ensureCeremonyDates(env.DB, ceremony);
  const data = await readCeremonyData(env, ceremonyId);
  return jsonResponse({
    ok: true,
    activeCeremonyId: ceremonyId,
    activeCeremonyData: data,
    ceremony: ensuredCeremony,
  });
}

async function handleCeremonySettings(request, env) {
  if (!canWriteAdmin(request)) return forbidden();
  const body = await readJsonBody(request);
  const ceremonyId = Number(body.ceremonyId);
  if (!ceremonyId) return badRequest("ceremonyId required");
  const ceremony = await getCeremony(env.DB, ceremonyId);
  if (!ceremony) return notFound();

  const preset = getCeremonyDatePreset(ceremonyId);
  await updateCeremonyDates(env.DB, ceremonyId, {
    beginAt: body.beginAt || "",
    endAt: body.endAt || "",
    seekersStartAt: body.seekersStartAt || "",
    datePresetKey: preset ? `custom:${preset.key}` : ceremony.datePresetKey || "",
  });
  const updated = await getCeremony(env.DB, ceremonyId);
  return jsonResponse({ ok: true, ceremony: updated });
}

async function handleTallies(request, env) {
  const body = await readJsonBody(request);
  const ceremonyId = Number(body.ceremonyId);
  const fellowshipName = String(body.fellowshipName || "");
  const itemId = Number(body.itemId);
  const date = String(body.date || "");
  const rawValue = body.value;
  if (!ceremonyId || !fellowshipName || !itemId || !date) {
    return badRequest("ceremonyId, fellowshipName, itemId, date are required");
  }
  if (!canWriteFellowship(request, fellowshipName)) {
    return forbidden();
  }
  const ceremony = await getCeremony(env.DB, ceremonyId);
  if (!ceremony) return notFound();
  const tallyDates = await listCeremonyTallyDates(env.DB, ceremonyId);
  if (tallyDates.length && !tallyDates.some((tallyDate) => tallyDate.date === date)) {
    return badRequest("この護摩供の集計日ではありません");
  }
  if (ceremonyId === 10 && !isEditableScheduledTallyDate(tallyDates, date)) {
    return badRequest("現在の集計日以外は入力できません。画面を再読み込みしてください。");
  }
  const fellowship = await getFellowshipByName(env.DB, fellowshipName);
  if (!fellowship) return badRequest("unknown fellowship");

  const isClearing = String(rawValue ?? "") === "";
  const value = Math.max(0, Number(rawValue) || 0);
  if (!isClearing && value > 0) {
    const prev = await getPreviousCumulativeValue(env.DB, {
      ceremonyId,
      fellowshipId: fellowship.id,
      itemId,
      date,
    });
    if (prev > 0 && value < prev) {
      return jsonResponse(
        { error: `累計数のため、前回入力値（${prev}）以上の数字を入力してください。` },
        { status: 400 },
      );
    }
  }
  const user = getCurrentUser(request);
  await upsertTally(env.DB, {
    ceremonyId,
    fellowshipId: fellowship.id,
    itemId,
    date,
    value,
    updatedBy: user.loginId || null,
  });
  return jsonResponse({ ok: true, value });
}

async function handleFellowshipTargets(request, env) {
  const body = await readJsonBody(request);
  const ceremonyId = Number(body.ceremonyId);
  const fellowshipName = String(body.fellowshipName || "");
  const itemId = Number(body.itemId);
  const value = Math.max(0, Number(body.value) || 0);
  if (!ceremonyId || !fellowshipName || !itemId) {
    return badRequest("ceremonyId, fellowshipName, itemId are required");
  }
  if (!canWriteFellowship(request, fellowshipName)) {
    return forbidden();
  }
  const ceremony = await getCeremony(env.DB, ceremonyId);
  if (!ceremony) return notFound();
  if (ceremony.targetsLockedAt) {
    return forbidden();
  }
  if (!canWriteAdmin(request) && areFellowshipTargetsLocked(ceremony)) {
    return forbidden();
  }
  const fellowship = await getFellowshipByName(env.DB, fellowshipName);
  if (!fellowship) return badRequest("unknown fellowship");
  await upsertFellowshipTarget(env.DB, { ceremonyId, fellowshipId: fellowship.id, itemId, value });
  return jsonResponse({ ok: true, value });
}

async function handleSummaryTargets(request, env) {
  if (!canWriteAdmin(request)) return forbidden();
  const body = await readJsonBody(request);
  const ceremonyId = Number(body.ceremonyId);
  const itemId = Number(body.itemId);
  const value = Math.max(0, Number(body.value) || 0);
  if (!ceremonyId || !itemId) {
    return badRequest("ceremonyId, itemId are required");
  }
  await upsertSummaryTargetOverride(env.DB, { ceremonyId, itemId, value });
  return jsonResponse({ ok: true, value });
}

async function handleReportSettings(request, env) {
  if (!canWriteAdmin(request)) return forbidden();
  const body = await readJsonBody(request);
  await updateReportSettings(env.DB, {
    enabled: Boolean(body.enabled),
    sendTime: REPORT_SEND_TIME,
    senderName: body.senderName || "",
    branchName: body.branchName || "",
    branchCode: body.branchCode || "",
    notifyEmail: body.notifyEmail || "",
  });
  return jsonResponse({ ok: true, reportSettings: await getReportSettings(env.DB) });
}

async function handleReportPdf(request, env) {
  if (!canWriteAdmin(request)) return forbidden();
  const url = new URL(request.url);
  let ceremonyId = Number(url.searchParams.get("ceremonyId") || 0);
  if (!ceremonyId) {
    ceremonyId = await getActiveCeremonyId(env.DB);
  }
  if (!ceremonyId) return badRequest("ceremonyId required");
  const ceremony = await getCeremony(env.DB, ceremonyId);
  if (!ceremony) return notFound();
  const pdf = await generateSummaryPdf(env, ceremonyId);
  return new Response(pdf, {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": contentDispositionForPdf(summaryPdfFileName(ceremony)),
    },
  });
}

async function handleReportSend(request, env) {
  if (!canWriteAdmin(request)) return forbidden();
  await runManualReport(env);
  const [reportSettings, reportHistory] = await Promise.all([
    getReportSettings(env.DB),
    listReportHistory(env.DB, 20),
  ]);
  return jsonResponse({ ok: true, reportSettings, reportHistory, latestHistory: reportHistory[0] || null });
}

async function handleReportSendThroughDate(request, env) {
  if (!canWriteAdmin(request)) return forbidden();
  const body = await readJsonBody(request);
  const reportDate = String(body.reportDate || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) {
    return badRequest("reportDate must be YYYY-MM-DD");
  }
  await runReportThroughDate(env, reportDate);
  const [reportSettings, reportHistory] = await Promise.all([
    getReportSettings(env.DB),
    listReportHistory(env.DB, 20),
  ]);
  return jsonResponse({ ok: true, reportSettings, reportHistory, latestHistory: reportHistory[0] || null });
}

export async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "POST") {
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return forbidden();
  }

  try {
    if (path === "/api/me" && request.method === "GET") return await handleMe(request, env);
    if (path === "/api/bootstrap" && request.method === "GET") return await handleBootstrap(request, env);
    if (path === "/api/active-ceremony" && request.method === "POST") return await handleActiveCeremony(request, env);
    if (path === "/api/ceremony-settings" && request.method === "POST") return await handleCeremonySettings(request, env);
    if (path === "/api/tallies" && request.method === "POST") return await handleTallies(request, env);
    if (path === "/api/fellowship-targets" && request.method === "POST") return await handleFellowshipTargets(request, env);
    if (path === "/api/summary-targets" && request.method === "POST") return await handleSummaryTargets(request, env);
    if (path === "/api/report-settings" && request.method === "POST") return await handleReportSettings(request, env);
    if (path === "/api/report-pdf" && request.method === "GET") return await handleReportPdf(request, env);
    if (path === "/api/report-send" && request.method === "POST") return await handleReportSend(request, env);
    if (path === "/api/report-send-through-date" && request.method === "POST") return await handleReportSendThroughDate(request, env);
    if (path === "/api/sync/masters" && request.method === "POST") return await handleSyncMasters(request, env);
    if (path === "/api/fellowships/all" && request.method === "GET") return await handleListAllFellowships(request, env);
    if (path === "/api/fellowships/enabled" && request.method === "POST") return await handleFellowshipEnabled(request, env);

    return notFound();
  } catch (error) {
    if (error instanceof RangeError) return jsonResponse({ error: "Request body is too large" }, { status: 413 });
    if (error instanceof SyntaxError) return badRequest("Invalid JSON body");
    throw error;
  }
}

async function handleSyncMasters(request, env) {
  if (!canWriteAdmin(request)) {
    return forbidden();
  }
  try {
    const result = await syncFellowships(env);
    return jsonResponse({ ok: true, ...result });
  } catch (error) {
    console.error("master sync failed:", error);
    return jsonResponse({ ok: false, error: "Master sync failed" }, { status: 502 });
  }
}

async function handleListAllFellowships(request, env) {
  if (!canWriteAdmin(request)) {
    return forbidden();
  }
  const fellowships = await listAllFellowships(env.DB);
  return jsonResponse({ fellowships });
}

async function handleFellowshipEnabled(request, env) {
  if (!canWriteAdmin(request)) {
    return forbidden();
  }
  const payload = await readJsonBody(request);
  const id = Number(payload.id);
  if (!id) {
    return badRequest("id is required");
  }
  await setFellowshipEnabled(env.DB, id, Boolean(payload.enabled));
  return jsonResponse({ ok: true });
}
