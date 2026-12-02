const db = require("../db/database.js");

const ALLOWED_ROLES = ["system", "user", "assistant"];

const MAX_MESSAGES = 30;
const MAX_MESSAGE_CHARS = 4000;
const MAX_TOTAL_CHARS = 8000;
const MAX_COMPLETION_TOKENS = 600;
const TIMEOUT_MS = 20000;

// Limits can be changed in .env without a deploy, read on every call.
function intFromEnv(name, fallback) {
    const value = parseInt(process.env[name], 10);

    return Number.isNaN(value) ? fallback : value;
}

function limits() {
    return {
        perMinute: intFromEnv("CHAT_PER_MINUTE", 8),
        perDay: intFromEnv("CHAT_PER_DAY", 50),
        tokensPerDay: intFromEnv("CHAT_TOKENS_PER_DAY", 60000),
        globalTokensPerDay: intFromEnv("CHAT_GLOBAL_TOKENS_PER_DAY", 3000000),
    };
}

// In-memory, resets on restart. Fine for one process, the daily caps are in sqlite.
const recentRequests = new Map();

function today() {
    return new Date().toISOString().slice(0, 10);
}

function run(sql, params) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, (err) => err ? reject(err) : resolve());
    });
}

function get(sql, params) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
    });
}

const chat = {
    isEnabled: function () {
        return process.env.CHAT_ENABLED !== "false";
    },

    isConfigured: function () {
        return Boolean(process.env.AZURE_ENDPOINT && process.env.AZURE_KEY &&
            process.env.AZURE_API_VERSION && process.env.AZURE_MODEL_NAME_AND_DEPLOYMENT);
    },

    // Returns an error message, or null if the messages are fine.
    validateMessages: function (messages) {
        if (!Array.isArray(messages) || messages.length === 0) {
            return "Required attribute messages must be a non-empty array.";
        }

        if (messages.length > MAX_MESSAGES) {
            return `Too many messages, max ${MAX_MESSAGES}.`;
        }

        let total = 0;

        for (const message of messages) {
            if (!message || typeof message !== "object" ||
                ALLOWED_ROLES.indexOf(message.role) === -1 ||
                typeof message.content !== "string") {
                return "Each message needs a role (system, user or assistant) " +
                    "and a string content.";
            }

            if (message.content.length > MAX_MESSAGE_CHARS) {
                return `A message is too long, max ${MAX_MESSAGE_CHARS} characters.`;
            }

            total += message.content.length;
        }

        if (total > MAX_TOTAL_CHARS) {
            return `The conversation is too long, max ${MAX_TOTAL_CHARS} characters in total.`;
        }

        return null;
    },

    // True if the key made too many requests the last minute. Counts the request if not.
    isRateLimited: function (apiKey) {
        const now = Date.now();
        const recent = (recentRequests.get(apiKey) || []).filter((t) => now - t < 60000);

        if (recent.length >= limits().perMinute) {
            recentRequests.set(apiKey, recent);
            return true;
        }

        recent.push(now);
        recentRequests.set(apiKey, recent);
        return false;
    },

    resetRateLimits: function () {
        recentRequests.clear();
    },

    // Returns null if allowed, otherwise a message describing which limit was reached.
    checkQuota: async function (apiKey) {
        const max = limits();
        const row = await get(
            "SELECT requests, tokens FROM chat_usage WHERE apiKey = ? AND day = ?",
            [apiKey, today()]
        );

        if (row && (row.requests >= max.perDay || row.tokens >= max.tokensPerDay)) {
            return "Daily chat limit reached for your API key. Try again tomorrow.";
        }

        const total = await get(
            "SELECT COALESCE(SUM(tokens), 0) AS tokens FROM chat_usage WHERE day = ?",
            [today()]
        );

        if (total.tokens >= max.globalTokensPerDay) {
            return "The chat has reached its daily limit for everyone. Try again tomorrow.";
        }

        return null;
    },

    addUsage: function (apiKey, tokens) {
        return run(
            `INSERT INTO chat_usage (apiKey, day, requests, tokens) VALUES (?, ?, 1, ?)
            ON CONFLICT(apiKey, day) DO UPDATE SET
            requests = requests + 1, tokens = tokens + excluded.tokens`,
            [apiKey, today(), tokens]
        );
    },

    // Calls Azure. Resolves to { status, body } where body is the parsed JSON (or null).
    // Rejects on network error or timeout.
    complete: async function (messages) {
        const endpoint = process.env.AZURE_ENDPOINT.replace(/\/$/, "");
        const deployment = encodeURIComponent(process.env.AZURE_MODEL_NAME_AND_DEPLOYMENT);
        const version = encodeURIComponent(process.env.AZURE_API_VERSION);
        const url = `${endpoint}/openai/deployments/${deployment}/chat/completions` +
            `?api-version=${version}`;

        const response = await fetch(url, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "api-key": process.env.AZURE_KEY,
            },
            // Only whitelisted fields, never forward anything else from the client.
            body: JSON.stringify({
                messages: messages.map((m) => ({ role: m.role, content: m.content })),
                max_completion_tokens: MAX_COMPLETION_TOKENS,
                // Reasoning tokens count against max_completion_tokens; with any reasoning
                // a long answer can end up empty with finish_reason "length".
                reasoning_effort: "none",
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });

        let body = null;

        try {
            body = await response.json();
        } catch (err) {
            body = null;
        }

        return { status: response.status, body: body };
    },
};

module.exports = chat;
