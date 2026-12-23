const path = require("path");
const dotenv = require("dotenv");
const envFile =
  process.env.NODE_ENV === "production" ? ".env.production" : ".env.local";
const configuredEnvPath = path.resolve(__dirname, envFile);
const fallbackEnvPath = path.resolve(__dirname, ".env");
dotenv.config({
  path: require("fs").existsSync(configuredEnvPath)
    ? configuredEnvPath
    : fallbackEnvPath,
});
if (configuredEnvPath !== fallbackEnvPath) {
  dotenv.config({ path: fallbackEnvPath });
}

const { notificationMiddleware } = require("./middware/notifications");
const seamlessWrapper = require("./services/helpers/historicalReportWrapper");
const express = require("express");
const app = express();
const session = require("express-session");
const serveIndex = require("serve-index");
const pool = require("./config/db");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const fs = require("fs");
const https = require("https");
const http = require("http");
const SocketService = require("./config/sockets");

const PORT = parseInt(process.env.PORT);
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT);
const HTTP_PORT = parseInt(process.env.HTTP_PORT);
const LOCAL_IP = process.env.LOCAL_IP;
const LOCAL_DOMAIN = process.env.LOCAL_DOMAIN;
const SERVER_MODE = process.env.SERVER_MODE;
const BIND_ADDRESS = process.env.BIND_ADDRESS;

console.log("Running in", process.env.NODE_ENV);
console.log(
  `SERVER_MODE=${SERVER_MODE}  BIND=${BIND_ADDRESS}  PORT=${PORT}  HTTPS=${HTTPS_PORT}  HTTP=${HTTP_PORT}`,
);

// ── Security headers ───────────────────────────────────────
app.use(
  helmet.contentSecurityPolicy({
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      scriptSrcAttr: ["'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "blob:", "https://res.cloudinary.com"],
      frameSrc: ["'self'", "blob:", "data:", "https://res.cloudinary.com"],
      frameAncestors: ["'self'"],
    },
  }),
);

app.use(helmet.hsts({ maxAge: 15552000, includeSubDomains: true }));
app.use(helmet.frameguard({ action: "sameorigin" }));
app.use(helmet.noSniff());
app.use(helmet.referrerPolicy({ policy: "same-origin" }));

app.use(morgan("dev"));

// ── CORS ───────────────────────────────────────────────────
const corsOrigins = [
  "http://localhost:5500",
  "https://localhost:5500",
  `http://localhost:${PORT}`,
  `https://localhost:${PORT}`,
  `https://localhost:${HTTPS_PORT}`,
  `http://localhost:${HTTP_PORT}`,
  "http://127.0.0.1:5500",
  "https://127.0.0.1:5500",
  `http://127.0.0.1:${PORT}`,
  `https://127.0.0.1:${PORT}`,
  `https://127.0.0.1:${HTTPS_PORT}`,
  LOCAL_DOMAIN ? `https://${LOCAL_DOMAIN}` : null,
  LOCAL_DOMAIN ? `https://${LOCAL_DOMAIN}:${HTTPS_PORT}` : null,
  LOCAL_DOMAIN ? `http://${LOCAL_DOMAIN}` : null,
  LOCAL_DOMAIN ? `http://${LOCAL_DOMAIN}:${HTTP_PORT}` : null,
  LOCAL_IP ? `https://${LOCAL_IP}` : null,
  LOCAL_IP ? `https://${LOCAL_IP}:${HTTPS_PORT}` : null,
  LOCAL_IP ? `http://${LOCAL_IP}` : null,
  LOCAL_IP ? `http://${LOCAL_IP}:${HTTP_PORT}` : null,
  "https://hicad.ng",
].filter(Boolean);

app.use(
  cors({
    origin: corsOrigins,
    methods: ["GET", "POST", "PUT", "DELETE"],
    credentials: true,
    // lets the browser read the export file name the server chose
    exposedHeaders: ["Content-Disposition"],
  }),
);

// Whose X-Forwarded-For to believe, so that req.ip (sign-in limits, audit log)
// is the user's address. Default: proxy.js on this machine, or in container
// mode the one proxy in front. TRUST_PROXY overrides it with the number of
// proxies in front of the app or a comma list of their addresses.
const TRUST_PROXY = (process.env.TRUST_PROXY || "").trim();
app.set(
  "trust proxy",
  /^\d+$/.test(TRUST_PROXY)
    ? Number(TRUST_PROXY)
    : TRUST_PROXY || (SERVER_MODE === "container" ? 1 : "loopback"),
);

// built-in body parsers (remove body-parser dependency)
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

// session config (use env values in production)
app.use(
  session({
    secret: process.env.JWT_SECRET || "super-secret",
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === "production",
      sameSite: process.env.COOKIE_SAMESITE || "lax",
      maxAge: 24 * 60 * 60 * 1000,
    },
  }),
);

app.use(notificationMiddleware);

// ── Static files ───────────────────────────────────────────
// Page files need a sign-in, and the sections and emolument pages the right to
// open them (middware/pageGate.js). Scripts, styles and pictures stay open.
app.use(require("./middware/pageGate"));
const publicFiles = express.static(path.join(__dirname, "public"));
app.use((req, res, next) => (req.noStatic ? next() : publicFiles(req, res, next)));
// Directory listing of /public removed (information exposure); static files are still served above.

// ── Health check ───────────────────────────────────────────
app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok", timestamp: Date.now() });
});

// ── Credentials header ─────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Credentials", "true");
  next();
});

// ── Error handler is registered after the routes (see startServer). ──

// ── SSL options ────────────────────────────────────────────
function getSSLOptions() {
  try {
    return {
      key: fs.readFileSync(path.join(__dirname, "key.pem")),
      cert: fs.readFileSync(path.join(__dirname, "cert.pem")),
    };
  } catch {
    console.warn("⚠️  SSL certs not found — HTTPS unavailable");
    return null;
  }
}

// ── Socket.IO ──────────────────────────────────────────────
// SocketService.init(server) is idempotent (it no-ops if called
// twice), so it's safe to call from any of the branches below —
// whichever server instance actually ends up listening gets it.
function attachSocketIO(server) {
  SocketService.init(server);
}

// ── Start server ───────────────────────────────────────────
async function startServer() {
  await seamlessWrapper.initialize();
  // While a restore runs, keep people out of the databases it rewrites
  require("./middware/maintenanceGate").mount(app);
  // Long PDF/Excel exports → background jobs (keeps them alive behind Cloudflare)
  require("./middware/asyncExport").mount(app);
  require("./routes")(app);
  require("./lib/access/startup").check(); // reports only; does not hold up the start

  // 404 — a path that matched no route and no static file. Browsers get a small
  // HTML page; API/XHR callers get JSON.
  app.use((req, res) => {
    res.status(404);
    if (req.method !== "OPTIONS" && String(req.headers.accept || "").includes("text/html")) {
      return res.type("html").send(
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<title>Page not found</title><style>body{margin:0;min-height:100vh;display:flex;' +
        'align-items:center;justify-content:center;font-family:system-ui,Segoe UI,Arial,sans-serif;' +
        'background:#0b1f3a;color:#e8eefc}.b{text-align:center;padding:2rem}.c{font-size:4rem;' +
        'font-weight:800;color:#f2c14e;margin:0}.m{opacity:.85;margin:.5rem 0 1.5rem}a{color:#0b1f3a;' +
        'background:#f2c14e;text-decoration:none;padding:.55rem 1.1rem;border-radius:.5rem;font-weight:600}</style>' +
        '</head><body><div class="b"><p class="c">404</p>' +
        '<p class="m">The page you asked for was not found.</p>' +
        '<a href="/">Go to sign in</a></div></body></html>'
      );
    }
    res.json({ error: "Not found" });
  });

  // Generic error handler — after all routes. The detail is logged on the
  // server only; the client receives a generic message (no environment,
  // configuration or internal variable names).
  app.use((err, req, res, next) => {
    console.error("Unhandled error:", err && (err.stack || err.message || err));
    if (res.headersSent) return next(err);
    res.status(err.status || 500).json({
      error: "An internal error occurred; please contact the administrator.",
    });
  });

  const ssl = getSSLOptions();

  switch (SERVER_MODE) {
    // ── network: bind to all interfaces (proper LAN router) ──
    case "network": {
      if (!ssl) {
        console.error("❌ network mode requires SSL certs");
        process.exit(1);
      }
      const server = https.createServer(ssl, app);
      server.listen(PORT, "0.0.0.0", () => {
        attachSocketIO(server);
        console.log(`🔒 HTTPS server → https://${LOCAL_IP}:${PORT}`);
        console.log(`🌐 LAN domain   → https://${LOCAL_DOMAIN}:${PORT}`);
      });
      break;
    }

    // ── container: plain HTTP on all interfaces (Coolify/Docker) ──
    // TLS is terminated by the Coolify proxy (Traefik/Caddy).
    case "container": {
      const server = http.createServer(app);
      // "::" = dual-stack: accepts IPv6 and IPv4 (Coolify networks are dual-stack)
      server.listen(PORT || 5500, "::", () => {
        attachSocketIO(server);
        console.log(
          `🐳 HTTP server  → http://[::]:${PORT || 5500} (IPv4 + IPv6)`,
        );
      });
      break;
    }

    // ── localhost: plain HTTP, no SSL, local only ─────────────
    case "localhost": {
      const server = http.createServer(app);
      server.listen(PORT, "127.0.0.1", () => {
        attachSocketIO(server);
        console.log(`🚀 HTTP server  → http://localhost:${PORT}`);
      });
      break;
    }

    // ── auto: HTTPS if certs exist, fallback to HTTP ──────────
    case "auto":
    default: {
      if (ssl) {
        const server = https.createServer(ssl, app);

        server.listen(PORT, BIND_ADDRESS, () => {
          attachSocketIO(server);
          if (BIND_ADDRESS === "0.0.0.0") {
            console.log(`🔒 HTTPS server → https://${LOCAL_IP}:${PORT}`);
            console.log(`🌐 LAN domain   → https://${LOCAL_DOMAIN}:${PORT}`);
          } else {
            console.log(`🔒 HTTPS server → https://localhost:${PORT}`);
          }
        });

        server.on("error", (err) => {
          if (["EADDRNOTAVAIL", "EADDRINUSE", "EACCES"].includes(err.code)) {
            console.warn(
              `⚠️  HTTPS on ${BIND_ADDRESS}:${PORT} failed (${err.code}) — falling back to HTTP localhost`,
            );
            const fallbackServer = http.createServer(app);
            fallbackServer.listen(PORT, "127.0.0.1", () => {
              attachSocketIO(fallbackServer);
              console.log(`🚀 Fallback HTTP → http://localhost:${PORT}`);
            });
          } else {
            console.error("❌ Server error:", err);
            process.exit(1);
          }
        });
      } else {
        // No certs — plain HTTP fallback
        console.warn("⚠️  No SSL certs found — starting plain HTTP");
        const server = http.createServer(app);
        server.listen(PORT, "127.0.0.1", () => {
          attachSocketIO(server);
          console.log(`🚀 HTTP server  → http://localhost:${PORT}`);
        });
      }
      break;
    }
  }
}

startServer().catch((err) => {
  console.error("❌ Failed to start server:", err);
  process.exit(1);
});
