// The second sign-in step for administrators (/auth/mfa).
(function () {
  "use strict";
  var box = document.getElementById("box"), msg = document.getElementById("msg");
  var token = localStorage.getItem("pre_login_token") || localStorage.getItem("token");
  var ticket = null, status = null;
  if (!token) { window.location.href = "personnel-user-login.html"; return; }

  async function api(path, body) {
    var res = await fetch("/auth/mfa/" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    var data = await res.json().catch(function () { return {}; });
    if (res.status === 401) { window.location.href = "personnel-user-login.html"; throw new Error("Please sign in again."); }
    if (!res.ok) throw new Error(data.message || data.error || "That did not work. Please try again.");
    return data;
  }
  function el(tag, props, kids) {
    var e = Object.assign(document.createElement(tag), props || {});
    (kids || []).forEach(function (k) { e.append(k); });
    return e;
  }
  function show() { msg.textContent = ""; box.replaceChildren.apply(box, arguments); var i = box.querySelector("input"); if (i) i.focus(); }
  function text(t) { return el("p", { textContent: t, className: "text-sm text-gray-700" }); }
  function button(label, cls, run) {
    var b = el("button", { type: "button", textContent: label, className: cls });
    b.onclick = function () { act(b, run); };
    return b;
  }
  async function act(b, run) {
    b.disabled = true; msg.textContent = "";
    try { await run(); } catch (e) {
      msg.textContent = e.message;
    } finally { b.disabled = false; }
  }
  function codeForm(label, opts, run) {
    var input = el("input", Object.assign({ id: "code", className: "m-in", autocomplete: "one-time-code", required: true }, opts));
    var go = el("button", { type: "submit", className: "m-go", textContent: "Confirm" });
    var form = el("form", {}, [el("label", { htmlFor: "code", textContent: label, className: "block mb-1 font-semibold text-blue-800" }), input, el("div", { style: "height:12px" }), go]);
    form.onsubmit = function (e) { e.preventDefault(); act(go, async function () { try { await run(input.value); } catch (x) { input.select(); throw x; } }); };
    return form;
  }
  var SIX = { inputMode: "numeric", pattern: "[0-9 ]*", maxLength: 7 };
  var six = function (v) { return v.replace(/\D/g, ""); };

  function done(data) {
    token = data.token;
    localStorage.setItem("token", token);
    localStorage.setItem("pre_login_token", token);
    if (data.recovery_codes) return codes(data.recovery_codes);
    if (data.recovery_left !== undefined && data.recovery_left < 4)
      return show(text("You have " + data.recovery_left + " recovery codes left. Get new ones now?"),
        button("Get new recovery codes", "m-go", async function () { codes((await api("recovery/new", {})).recovery_codes); }),
        button("Later", "m-alt", finished));
    finished();
  }
  function leave() { window.location.href = "user-dashboard.html"; }
  // Every step is passed: only now is the person signed in
  function finished() { return LoginSuccess.show().then(leave); }
  function codes(list) {
    var tick = el("input", { type: "checkbox", id: "kept" });
    var go = button("Continue", "m-go", finished);
    go.disabled = true;
    tick.onchange = function () { go.disabled = !tick.checked; };
    show(text("Your recovery codes. Each works once if you lose your phone. Print them or write them down and lock them away. They are not shown again."),
      el("div", { className: "m-codes" }, list.map(function (c) { return el("span", { textContent: c }); })),
      button("Print", "m-alt", async function () { window.print(); }),
      el("label", { className: "text-sm text-gray-700" }, [tick, " I have kept these codes safe"]), go);
  }

  // ── Steps ──
  async function sendEmail() { var r = await api("email/send", {}); emailCode(r.sent_to); }
  function emailCode(to) {
    show(text("We sent a 6-digit code to " + to + ". It works for 10 minutes."),
      codeForm("Code from the e-mail", SIX, async function (v) {
        var r = await api("email/verify", { code: six(v) });
        ticket = r.ticket;
        if (r.token) return done(r);
        await setUpApp();
      }),
      button("Send another code", "m-link", sendEmail));
  }
  async function setUpApp() {
    var r = await api("totp/start", { ticket: ticket });
    show(text("1. Install an authenticator app, such as Google Authenticator or Microsoft Authenticator."),
      text("2. Scan this picture with the app."),
      el("img", { src: r.qr, alt: "Set-up code for your authenticator app", width: 220, height: 220, style: "display:block;margin-left:auto;margin-right:auto" }),
      el("details", {}, [el("summary", { textContent: "Cannot scan it?", className: "text-sm text-blue-700" }), el("p", { textContent: "Type this key into the app: " + r.key.match(/.{1,4}/g).join(" "), className: "text-sm text-gray-700", style: "word-break:break-word" })]),
      codeForm("3. Enter the 6-digit code the app shows", SIX, async function (v) { done(await api("totp/confirm", { ticket: ticket, code: six(v) })); }));
  }
  function recovery() {
    show(text("Enter one of the recovery codes you kept when you set this up."),
      codeForm("Recovery code", { maxLength: 24 }, async function (v) { done(await api("recovery/verify", { code: v })); }),
      button("Back", "m-link", async function () { ask(); }));
  }
  function ask() {
    show(codeForm("Code from your authenticator app", SIX, async function (v) { done(await api("totp/verify", { code: six(v) })); }),
      button("I do not have my phone", "m-link", async function () { recovery(); }));
  }

  (async function () {
    try {
      status = await api("status");
      if (!status.required || status.done) return leave();
      if (status.totp) return ask();
      show(text(status.enrol
        ? "Your account can manage the payroll, so it needs a second step as well as your password. First we send a code to your e-mail."
        : "Your account has officer or administrator pages, so it needs a second step as well as your password."),
        button("Send me a code", "m-go", sendEmail));
    } catch (e) { box.textContent = ""; msg.textContent = e.message; }
  })();
})();
