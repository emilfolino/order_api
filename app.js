require('dotenv').config();

const express = require('express');
const bodyParser = require('body-parser');
const path = require('path');
const morgan = require('morgan');
const cors = require('cors');

const v1 = require("./v1/index.js");
const v2 = require("./v2/index.js");

const app = express();

app.use(cors());
app.options('*', cors());

app.disable('x-powered-by');

app.set("view engine", "ejs");

const port = process.env.PORT || 8111;

// Never write API keys to the log, they can be sent in the query string.
morgan.token('url', (req) => (req.originalUrl || req.url)
    .replace(/([?&]api_key=)[^&]*/gi, '$1[redacted]'));

// don't show the log when it is test
if (process.env.NODE_ENV !== 'test') {
    // use morgan to log at command line
    app.use(morgan('combined')); // 'combined' outputs the Apache style LOGs
}

app.use((req, res, next) => {
    res.set({
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
    });
    next();
});

app.use(bodyParser.json()); // for parsing application/json
app.use(bodyParser.urlencoded({ extended: true })); // for parsing application/x-www-form-urlencoded

app.use(express.static(path.join(__dirname, "public")));

app.use("/v2", v2);

app.get('/', (req, res) => res.redirect('/v2'));

app.use("/", v1);

// Last resort error handler, so stack traces and file paths never reach the client.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;

    if (status === 500) {
        console.error(err);
    }

    res.status(status).json({
        errors: {
            status: status,
            source: req.path,
            title: status === 500 ? "Server error" : "Bad request",
            detail: status === 500 ?
                "Something went wrong on the server." :
                "The request could not be processed, check the request body."
        }
    });
});

const server = app.listen(port, () => console.log('Order api listening on port ' + port));

module.exports = server;
