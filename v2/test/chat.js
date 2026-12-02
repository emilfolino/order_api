/* global it describe before beforeEach after */

process.env.NODE_ENV = 'test';
process.env.AZURE_ENDPOINT = "https://example.invalid/";
process.env.AZURE_KEY = "test-azure-key";
process.env.AZURE_API_VERSION = "2024-04-01-preview";
process.env.AZURE_MODEL_NAME_AND_DEPLOYMENT = "test-deployment";

const chai = require('chai');
const chaiHttp = require('chai-http');
const HTMLParser = require('node-html-parser');

const server = require('../../app.js');
const db = require("../db/database.js");
const chatModel = require("../models/chat.js");

chai.should();
chai.use(chaiHttp);

const realFetch = global.fetch;
const messages = [{ role: "user", content: "Hej" }];

let apiKey = "";
let azureCalls = [];
let azureReply;

function azureOk(content, totalTokens) {
    return {
        status: 200,
        body: {
            choices: [{
                index: 0,
                finish_reason: "stop",
                message: { role: "assistant", content: content, refusal: null },
                content_filter_results: { hate: { filtered: false } },
            }],
            routing: { secret: "internal" },
            usage: {
                prompt_tokens: 10,
                completion_tokens: totalTokens - 10,
                total_tokens: totalTokens,
            },
        },
    };
}

function post(body) {
    return chai.request(server).post("/v2/chat/completions").send(body);
}

describe('chat', () => {
    before(() => {
        return new Promise((resolve) => {
            db.run("DELETE FROM apikeys", () => {
                db.run("DELETE FROM chat_usage", () => {
                    chai.request(server)
                        .post("/v2/auth/api_key/confirmation")
                        .send({ email: "test@chat.com", gdpr: "gdpr" })
                        .end((err, res) => {
                            const html = HTMLParser.parse(res.text);

                            apiKey = html.querySelector('#apikey').childNodes[0].rawText;
                            resolve();
                        });
                });
            });
        });
    });

    beforeEach((done) => {
        azureCalls = [];
        azureReply = azureOk("Hej själv!", 25);
        chatModel.resetRateLimits();
        delete process.env.CHAT_ENABLED;
        delete process.env.CHAT_PER_MINUTE;
        delete process.env.CHAT_PER_DAY;
        delete process.env.CHAT_TOKENS_PER_DAY;
        delete process.env.CHAT_GLOBAL_TOKENS_PER_DAY;

        global.fetch = async (url, options) => {
            azureCalls.push({ url: url, options: options });

            if (azureReply instanceof Error) {
                throw azureReply;
            }

            return {
                status: azureReply.status,
                json: async () => azureReply.body,
            };
        };

        db.run("DELETE FROM chat_usage", () => done());
    });

    after(() => {
        global.fetch = realFetch;
    });

    describe('POST /v2/chat/completions', () => {
        it('should get 401 without api_key', async () => {
            const res = await post({ messages: messages });

            res.should.have.status(401);
            azureCalls.length.should.equal(0);
        });

        it('should get 400 JSON without a stack trace on malformed JSON', async () => {
            const res = await chai.request(server)
                .post("/v2/chat/completions")
                .set("content-type", "application/json")
                .send("{bad");

            res.should.have.status(400);
            res.should.be.json;
            res.body.errors.status.should.equal(400);
            res.text.should.not.contain("node_modules");
            res.text.should.not.contain(" at ");
        });

        it('should get 400 without messages', async () => {
            const res = await post({ api_key: apiKey });

            res.should.have.status(400);
            res.body.errors.status.should.equal(400);
            azureCalls.length.should.equal(0);
        });

        it('should get 400 for a bad role', async () => {
            const res = await post({
                api_key: apiKey,
                messages: [{ role: "tool", content: "x" }],
            });

            res.should.have.status(400);
        });

        it('should get 400 for a message that is too long', async () => {
            const res = await post({
                api_key: apiKey,
                messages: [{ role: "user", content: "a".repeat(4001) }],
            });

            res.should.have.status(400);
        });

        it('should get 400 for a conversation that is too long', async () => {
            const long = { role: "user", content: "a".repeat(3000) };
            const res = await post({ api_key: apiKey, messages: [long, long, long] });

            res.should.have.status(400);
        });

        it('should get 200 and a stripped answer, forwarding only whitelisted fields', async () => {
            const res = await post({
                api_key: apiKey,
                messages: messages,
                model: "gpt-expensive",
                stream: true,
                max_completion_tokens: 100000,
            });

            res.should.have.status(200);
            res.body.choices[0].message.content.should.equal("Hej själv!");
            res.body.choices[0].message.role.should.equal("assistant");
            res.body.usage.total_tokens.should.equal(25);
            res.body.should.not.have.property("routing");
            res.body.choices[0].should.not.have.property("content_filter_results");

            azureCalls.length.should.equal(1);
            azureCalls[0].url.should.equal(
                "https://example.invalid/openai/deployments/test-deployment" +
                "/chat/completions?api-version=2024-04-01-preview"
            );
            azureCalls[0].options.headers["api-key"].should.equal("test-azure-key");

            const sent = JSON.parse(azureCalls[0].options.body);

            Object.keys(sent).sort().should.deep.equal(
                ["max_completion_tokens", "messages", "reasoning_effort"]
            );
            sent.max_completion_tokens.should.equal(600);
            sent.reasoning_effort.should.equal("none");
        });

        it('should get 429 when the per-minute limit is reached', async () => {
            process.env.CHAT_PER_MINUTE = "2";

            (await post({ api_key: apiKey, messages: messages })).should.have.status(200);
            (await post({ api_key: apiKey, messages: messages })).should.have.status(200);

            const res = await post({ api_key: apiKey, messages: messages });

            res.should.have.status(429);
            azureCalls.length.should.equal(2);
        });

        it('should get 429 when the daily request limit is reached', async () => {
            process.env.CHAT_PER_DAY = "1";

            (await post({ api_key: apiKey, messages: messages })).should.have.status(200);

            const res = await post({ api_key: apiKey, messages: messages });

            res.should.have.status(429);
            azureCalls.length.should.equal(1);
        });

        it('should get 429 when the daily token limit is reached', async () => {
            process.env.CHAT_TOKENS_PER_DAY = "20";

            (await post({ api_key: apiKey, messages: messages })).should.have.status(200);

            const res = await post({ api_key: apiKey, messages: messages });

            res.should.have.status(429);
        });

        it('should get 429 when the global token limit is reached', async () => {
            process.env.CHAT_GLOBAL_TOKENS_PER_DAY = "20";

            (await post({ api_key: apiKey, messages: messages })).should.have.status(200);

            const res = await post({ api_key: apiKey, messages: messages });

            res.should.have.status(429);
            res.body.errors.detail.should.contain("everyone");
        });

        it('should get 503 when the chat is disabled', async () => {
            process.env.CHAT_ENABLED = "false";

            const res = await post({ api_key: apiKey, messages: messages });

            res.should.have.status(503);
            azureCalls.length.should.equal(0);
        });

        it('should get 400 when Azure content filters the prompt', async () => {
            azureReply = { status: 400, body: { error: { code: "content_filter" } } };

            const res = await post({ api_key: apiKey, messages: messages });

            res.should.have.status(400);
            res.body.errors.title.should.equal("Content filtered");
        });

        it('should get 429 when Azure is rate limiting', async () => {
            azureReply = { status: 429, body: { error: { code: "429" } } };

            const res = await post({ api_key: apiKey, messages: messages });

            res.should.have.status(429);
        });

        it('should get 502 and not leak Azure details on an Azure error', async () => {
            azureReply = { status: 500, body: { error: { message: "secret-detail" } } };

            const res = await post({ api_key: apiKey, messages: messages });

            res.should.have.status(502);
            JSON.stringify(res.body).should.not.contain("secret-detail");
        });

        it('should get 502 on a network error', async () => {
            azureReply = new Error("connection refused");

            const res = await post({ api_key: apiKey, messages: messages });

            res.should.have.status(502);
        });

        it('should get 504 on a timeout', async () => {
            const timeout = new Error("timed out");

            timeout.name = "TimeoutError";
            azureReply = timeout;

            const res = await post({ api_key: apiKey, messages: messages });

            res.should.have.status(504);
        });

        it('should not count failed requests as usage', async () => {
            azureReply = { status: 500, body: null };

            await post({ api_key: apiKey, messages: messages });

            const row = await new Promise((resolve) => {
                db.get("SELECT COUNT(*) AS n FROM chat_usage", (err, r) => resolve(r));
            });

            row.n.should.equal(0);
        });
    });
});
