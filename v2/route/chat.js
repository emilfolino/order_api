const express = require('express');
const router = express.Router();

const chat = require("../models/chat.js");

function errorResponse(res, status, title, detail) {
    return res.status(status).json({
        errors: {
            status: status,
            source: "/chat/completions",
            title: title,
            detail: detail
        }
    });
}

router.post('/completions', async (req, res) => {
    if (!chat.isEnabled()) {
        return errorResponse(res, 503, "Chat disabled",
            "The chat is temporarily disabled.");
    }

    if (!chat.isConfigured()) {
        return errorResponse(res, 503, "Chat not configured",
            "The chat is not configured on the server.");
    }

    const invalid = chat.validateMessages(req.body.messages);

    if (invalid) {
        return errorResponse(res, 400, "Invalid messages", invalid);
    }

    const apiKey = req.query.api_key || req.body.api_key;

    if (chat.isRateLimited(apiKey)) {
        return errorResponse(res, 429, "Too many requests",
            "Too many chat requests, wait a minute and try again.");
    }

    try {
        const quota = await chat.checkQuota(apiKey);

        if (quota) {
            return errorResponse(res, 429, "Chat limit reached", quota);
        }

        const result = await chat.complete(req.body.messages);
        const body = result.body;

        if (result.status === 400 && body && body.error &&
            body.error.code === "content_filter") {
            return errorResponse(res, 400, "Content filtered",
                "The message was blocked by the content filter. Rephrase it and try again.");
        }

        if (result.status === 429) {
            return errorResponse(res, 429, "Chat busy",
                "The chat service is busy, try again in a moment.");
        }

        // Never forward Azure's own error body, it can contain internal details.
        if (result.status !== 200 || !body || !Array.isArray(body.choices) ||
            body.choices.length === 0) {
            console.error("Azure chat error", result.status,
                body && body.error ? body.error.code : "");
            return errorResponse(res, 502, "Chat service error",
                "The chat service failed to answer.");
        }

        const usage = body.usage || {};

        await chat.addUsage(apiKey, usage.total_tokens || 0);

        // Same shape as Azure/OpenAI, minus the extras we do not want to expose.
        return res.json({
            choices: body.choices.map((choice) => ({
                index: choice.index,
                finish_reason: choice.finish_reason,
                message: {
                    role: choice.message.role,
                    content: choice.message.content,
                },
            })),
            usage: {
                prompt_tokens: usage.prompt_tokens,
                completion_tokens: usage.completion_tokens,
                total_tokens: usage.total_tokens,
            },
        });
    } catch (err) {
        if (err.name === "TimeoutError" || err.name === "AbortError") {
            return errorResponse(res, 504, "Chat timeout",
                "The chat service took too long to answer.");
        }

        console.error("Chat error", err.message);
        return errorResponse(res, 502, "Chat service error",
            "The chat service failed to answer.");
    }
});

module.exports = router;
