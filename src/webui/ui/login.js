(function () {
  var form = document.getElementById("loginForm");
  var input = document.getElementById("pwdInput");
  var errBox = document.getElementById("errMsg");
  var btn = document.getElementById("btnSubmit");
  if (!form || !input) return;

  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var pwd = String(input.value || "").trim();
    if (!pwd) {
      errBox.textContent = "请输入访问口令";
      return;
    }
    btn.disabled = true;
    errBox.textContent = "";
    fetch("/auth/webui-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: pwd }),
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return { status: r.status, body: j };
        });
      })
      .then(function (res) {
        if (res.status === 200 && res.body && res.body.ok) {
          window.location.replace("/");
          return;
        }
        btn.disabled = false;
        errBox.textContent =
          (res.body && res.body.error) || "登录失败，请核对口令后重试";
      })
      .catch(function (e) {
        btn.disabled = false;
        errBox.textContent = "请求异常: " + (e && e.message ? e.message : String(e));
      });
  });
})();
