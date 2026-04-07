const path = require("path");

const { google } = require("googleapis");

const settings = require(path.join(__dirname, "..", "config", "settings.json"));
const {
  GOOGLE_SCOPES,
  authorizeWithCode: authorizeGoogleWithCode,
  formatGoogleApiError,
  getAuthUrl: getGoogleAuthUrl,
  getAuthorizedClient: getGoogleAuthorizedClient,
  getGoogleServiceConfig
} = require(path.join(__dirname, "google_oauth.js"));

const SCOPES = settings.google_calendar?.token_path && settings.google_drive?.token_path
  && settings.google_calendar.token_path === settings.google_drive.token_path
  ? GOOGLE_SCOPES.driveCombined
  : GOOGLE_SCOPES.calendar;

function getCalendarConfig() {
  return getGoogleServiceConfig("calendar");
}

async function getAuthUrl() {
  return getGoogleAuthUrl({
    serviceName: "calendar",
    scopes: SCOPES
  });
}

async function authorizeWithCode(code) {
  return authorizeGoogleWithCode(code, {
    serviceName: "calendar",
    scopes: SCOPES
  });
}

async function getAuthorizedClient() {
  return getGoogleAuthorizedClient({
    serviceName: "calendar",
    scopes: SCOPES
  });
}

async function getCalendarApi() {
  const auth = await getAuthorizedClient();
  return google.calendar({ version: "v3", auth });
}

function resolveCalendarId(value) {
  if (typeof value === "string" && value.trim()) {
    return value;
  }
  return getCalendarConfig().calendar_id;
}

function resolveCreateEventArgs(calendarIdOrEvent, maybeEvent) {
  if (maybeEvent && typeof maybeEvent === "object") {
    return {
      calendarId: resolveCalendarId(calendarIdOrEvent),
      event: maybeEvent
    };
  }

  return {
    calendarId: resolveCalendarId(),
    event: calendarIdOrEvent
  };
}

function resolveDeleteEventArgs(calendarIdOrEventId, maybeEventId) {
  if (typeof maybeEventId === "string" && maybeEventId.trim()) {
    return {
      calendarId: resolveCalendarId(calendarIdOrEventId),
      eventId: maybeEventId
    };
  }

  return {
    calendarId: resolveCalendarId(),
    eventId: calendarIdOrEventId
  };
}

function classifyEventType(text) {
  const keywords = settings.google_calendar?.event_keywords || {};
  const source = String(text || "");
  for (const [type, words] of Object.entries(keywords)) {
    if ((words || []).some((word) => source.includes(word))) {
      return type;
    }
  }
  return "general";
}

function buildReminders(eventType) {
  const config = settings.google_calendar || {};
  const overrides = [];

  if (eventType === "exam") {
    const exam = config.reminder_exam || {};
    if (Number.isFinite(exam.days_before)) {
      overrides.push({ method: "popup", minutes: exam.days_before * 24 * 60 });
    }
    if (Number.isFinite(exam.hours_before)) {
      overrides.push({ method: "popup", minutes: exam.hours_before * 60 });
    }
  } else if (eventType === "assignment") {
    const assignment = config.reminder_assignment || {};
    if (Number.isFinite(assignment.days_before)) {
      overrides.push({ method: "popup", minutes: assignment.days_before * 24 * 60 });
    }
  } else if (eventType === "participation") {
    const participation = config.reminder_participation || {};
    if (Number.isFinite(participation.minutes_before)) {
      overrides.push({ method: "popup", minutes: participation.minutes_before });
    }
  }

  return overrides.length
    ? { useDefault: false, overrides }
    : { useDefault: true };
}

function normalizeDateRange(dateInput) {
  const date = new Date(dateInput);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid event date: ${dateInput}`);
  }

  const start = new Date(date);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return {
    timeMin: start.toISOString(),
    timeMax: end.toISOString()
  };
}

async function findDuplicateEvent(calendarId, summary, date) {
  try {
    const api = await getCalendarApi();
    const { timeMin, timeMax } = normalizeDateRange(date);
    const response = await api.events.list({
      calendarId,
      q: summary,
      timeMin,
      timeMax,
      singleEvents: true,
      maxResults: 50,
      orderBy: "startTime"
    });

    return (response.data.items || []).find((item) => item.summary === summary) || null;
  } catch (error) {
    throw await formatGoogleApiError(error, {
      serviceName: "calendar",
      scopes: SCOPES,
      enableUrl: "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com"
    });
  }
}

async function createEvent(calendarId, event) {
  const resolved = resolveCreateEventArgs(calendarId, event);
  try {
    const api = await getCalendarApi();
    const response = await api.events.insert({
      calendarId: resolved.calendarId,
      requestBody: resolved.event
    });
    return response.data;
  } catch (error) {
    throw await formatGoogleApiError(error, {
      serviceName: "calendar",
      scopes: SCOPES,
      enableUrl: "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com"
    });
  }
}

async function deleteEvent(calendarId, eventId) {
  const resolved = resolveDeleteEventArgs(calendarId, eventId);
  try {
    const api = await getCalendarApi();
    await api.events.delete({
      calendarId: resolved.calendarId,
      eventId: resolved.eventId
    });
  } catch (error) {
    throw await formatGoogleApiError(error, {
      serviceName: "calendar",
      scopes: SCOPES,
      enableUrl: "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com"
    });
  }
}

async function listUpcomingEvents(limit = 10, options = {}) {
  try {
    const api = await getCalendarApi();
    const calendarId = resolveCalendarId(options.calendarId);
    const response = await api.events.list({
      calendarId,
      timeMin: new Date().toISOString(),
      singleEvents: true,
      orderBy: "startTime",
      maxResults: limit
    });

    return response.data.items || [];
  } catch (error) {
    throw await formatGoogleApiError(error, {
      serviceName: "calendar",
      scopes: SCOPES,
      enableUrl: "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com"
    });
  }
}

function buildTestEvent() {
  const calendarId = settings.google_calendar.calendar_id;
  const start = new Date();
  start.setMinutes(start.getMinutes() + 10);
  const end = new Date(start);
  end.setMinutes(end.getMinutes() + 30);
  return {
    calendarId,
    event: {
      summary: "[테스트] AutoLecture 연동",
      description: "AutoLecture Google Calendar integration smoke test",
      start: { dateTime: start.toISOString(), timeZone: settings.schedule?.timezone || "Asia/Seoul" },
      end: { dateTime: end.toISOString(), timeZone: settings.schedule?.timezone || "Asia/Seoul" },
      reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 5 }] }
    }
  };
}

function parseArgs(argv) {
  const args = {};
  for (const rawArg of argv) {
    if (!rawArg.startsWith("--")) {
      continue;
    }
    const [key, value = "true"] = rawArg.slice(2).split("=");
    args[key] = value;
  }
  return args;
}

async function main() {
  const [command] = process.argv.slice(2).filter((value) => !value.startsWith("--"));
  const args = parseArgs(process.argv.slice(2));

  if (command === "auth-url") {
    const authUrl = await getAuthUrl();
    console.log(JSON.stringify({
      ok: true,
      auth_url: authUrl,
      required_scopes: SCOPES,
      note: settings.google_drive?.token_path && settings.google_calendar?.token_path === settings.google_drive?.token_path
        ? "This auth URL uses the shared Calendar+Drive token scope set."
        : "This auth URL uses Calendar scope only."
    }, null, 2));
    return;
  }

  if (command === "exchange-code" || command === "auth-code") {
    const result = await authorizeWithCode(args.code);
    console.log(JSON.stringify({
      ok: true,
      token_path: result.tokenPath,
      granted_scopes: result.granted_scopes
    }, null, 2));
    return;
  }

  if (command === "test-event") {
    const { calendarId, event } = buildTestEvent();
    const duplicate = await findDuplicateEvent(calendarId, event.summary, event.start.dateTime);
    if (duplicate) {
      await deleteEvent(calendarId, duplicate.id);
    }
    const created = await createEvent(calendarId, event);
    await deleteEvent(calendarId, created.id);
    console.log(JSON.stringify({ ok: true, created_event_id: created.id, deleted: true }, null, 2));
    return;
  }

  throw new Error("Usage: node modules/calendar_sync.js <auth-url|auth-code|exchange-code|test-event> [--code=...]");
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}

module.exports = {
  authorizeWithCode,
  buildReminders,
  classifyEventType,
  createEvent,
  deleteEvent,
  findDuplicateEvent,
  getAuthUrl,
  getAuthorizedClient,
  listUpcomingEvents
};
