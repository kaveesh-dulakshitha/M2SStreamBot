import { MongoClient } from "mongodb";
import { google } from "googleapis";

const {
  MONGO_URI,
  DB_NAME,
  COLLECTION_NAME,
  SHEET_ID,
  SHEET_TAB_NAME = "Sheet1",
  GOOGLE_CREDENTIALS,
  BOT_TOKEN,
  CHAT_ID,
} = process.env;

function validateEnv() {
  const required = {
    MONGO_URI,
    DB_NAME,
    COLLECTION_NAME,
    SHEET_ID,
    GOOGLE_CREDENTIALS,
    BOT_TOKEN,
    CHAT_ID,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value || !value.trim())
    .map(([key]) => key);

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }
}

async function getMongoMovies() {
  const client = new MongoClient(MONGO_URI);
  try {
    await client.connect();
    const collection = client.db(DB_NAME).collection(COLLECTION_NAME);

    const docs = await collection
      .find(
        {
          video_id: { $exists: true, $nin: [null, ""] },
          name: { $exists: true, $nin: [null, ""] },
        },
        { projection: { _id: 0, video_id: 1, name: 1 } }
      )
      .toArray();

    const seen = new Set();
    const movies = [];
    for (const doc of docs) {
      const videoId = String(doc.video_id).trim();
      const name = String(doc.name).trim();
      if (videoId && name && !seen.has(videoId)) {
        seen.add(videoId);
        movies.push({ video_id: videoId, name });
      }
    }
    return movies;
  } finally {
    await client.close();
  }
}

async function getSheetsClient() {
  let credentials;
  try {
    credentials = JSON.parse(GOOGLE_CREDENTIALS);
  } catch (err) {
    throw new Error("GOOGLE_CREDENTIALS is not valid JSON.");
  }

  if (credentials.private_key) {
    credentials.private_key = credentials.private_key.replace(/\\n/g, "\n");
  }

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });

  return google.sheets({ version: "v4", auth });
}

async function ensureHeaderAndGetExistingIds(sheets) {
  const range = `${SHEET_TAB_NAME}!A:B`;
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range,
  });

  const rows = res.data.values || [];
  const existingIds = new Set();

  if (rows.length === 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `${SHEET_TAB_NAME}!A1:B1`,
      valueInputOption: "RAW",
      requestBody: {
        values: [["video_id", "name"]],
      },
    });
    return existingIds;
  }

  for (let i = 0; i < rows.length; i++) {
    const colA = rows[i]?.[0] ? String(rows[i][0]).trim() : "";
    const colB = rows[i]?.[1] ? String(rows[i][1]).trim() : "";

    if (i === 0 && colA.toLowerCase() === "video_id" && colB.toLowerCase() === "name") {
      continue;
    }

    if (colA) {
      existingIds.add(colA);
    }
  }

  return existingIds;
}

async function appendNewMovies(sheets, newMovies) {
  const values = newMovies.map((m) => [m.video_id, m.name]);

  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `${SHEET_TAB_NAME}!A:B`,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: {
      values,
    },
  });
}

function buildMessages(newMovies) {
  const header = `🎬 New ${newMovies.length} ${newMovies.length === 1 ? "Movie" : "Movies"} Added Google Sheet! 😊\n\n`;
  const lines = newMovies.map((m, idx) => `${idx + 1}. ${m.name}`);

  const messages = [];
  let current = header;

  for (const line of lines) {
    const addition = `${line}\n`;
    if ((current + addition).length > 4000) {
      messages.push(current.trimEnd());
      current = `${addition}`;
    } else {
      current += addition;
    }
  }

  if (current.trim().length > 0) {
    messages.push(current.trimEnd());
  }

  return messages;
}

async function sendTelegramMessages(messages) {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;

  for (const text of messages) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: CHAT_ID,
        text,
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Telegram API error (${response.status}): ${errorBody}`);
    }
  }
}

async function run() {
  validateEnv();

  const mongoMovies = await getMongoMovies();
  const sheets = await getSheetsClient();
  const existingIds = await ensureHeaderAndGetExistingIds(sheets);

  const newMovies = mongoMovies.filter((movie) => !existingIds.has(movie.video_id));

  if (newMovies.length === 0) {
    console.log("No new movies found. Sheet and Telegram unchanged.");
    return;
  }

  await appendNewMovies(sheets, newMovies);
  console.log(`Added ${newMovies.length} new movie(s) to Google Sheet.`);

  const messages = buildMessages(newMovies);
  await sendTelegramMessages(messages);
  console.log("Sent Telegram notification.");
}

run().catch((err) => {
  console.error("Sync failed:", err);
  process.exit(1);
});
