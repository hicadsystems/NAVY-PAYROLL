// The "Logging you in… / Login successful!" popup, shared by the sign-in page,
// the second-step page and the payroll class picker. Show it only when every
// step for the page the person is going to has been passed.
//
//   LoginSuccess.show().then(() => { window.location.href = "…"; });
//   LoginSuccess.wait("Verifying…");   // spinner only, while going to the next step
(function () {
  "use strict";
  var CHECK_AT = 1200, DONE_AT = 2500; // ms
  var box = null;

  function close() {
    if (box) box.remove();
    box = null;
  }

  function open(text) {
    close();
    box = document.createElement("div");
    box.id = "loginSuccessPopup";
    box.setAttribute("role", "status");
    box.style.cssText = "position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.5)";
    var card = document.createElement("div");
    card.style.cssText = "width:20rem;max-width:90vw;padding:24px;border-radius:8px;background:#fff;text-align:center;box-shadow:0 20px 25px -5px rgba(0,0,0,.2)";
    var spinner = document.createElement("div");
    spinner.style.cssText = "width:40px;height:40px;margin:0 auto 16px;border:5px solid #dbeafe;border-top-color:#2563eb;border-radius:50%";
    if (spinner.animate) spinner.animate([{ transform: "rotate(0)" }, { transform: "rotate(360deg)" }], { duration: 900, iterations: Infinity });
    var message = document.createElement("p");
    message.id = "loginMessage";
    message.textContent = text;
    message.style.cssText = "margin:0;font-size:18px;font-weight:600;color:#374151";
    card.append(spinner, message);
    box.append(card);
    document.body.append(box);
    return { spinner: spinner, message: message };
  }

  // Back button: the browser may bring the page back with the popup still up
  window.addEventListener("pageshow", function (e) { if (e.persisted) close(); });

  window.LoginSuccess = {
    wait: function (text) { open(text || "Please wait…"); },
    show: function () {
      var p = open("Logging you in...");
      return new Promise(function (resolve) {
        setTimeout(function () {
          p.spinner.style.display = "none";
          p.message.textContent = "✔ Login successful!";
          p.message.style.color = "#16a34a";
        }, CHECK_AT);
        setTimeout(resolve, DONE_AT);
      });
    },
  };
})();
