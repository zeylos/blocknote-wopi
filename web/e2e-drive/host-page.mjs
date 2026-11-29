// A static page that plays the part of the Drive interface: it posts the launch form into an iframe.
// Usage: node host-page.mjs <port>. The launch data is in the hash of the address, as JSON.
import { createServer } from "node:http";

const port = Number(process.argv[2]);

const page = `<!doctype html>
<meta charset="utf-8">
<title>Host page</title>
<style>iframe { width: 100%; height: 600px; border: 1px solid #888; }</style>
<h1>Host page</h1>
<iframe name="office_frame" allow="clipboard-read *; clipboard-write *"></iframe>
<script>
  const data = JSON.parse(decodeURIComponent(location.hash.slice(1)));
  const form = document.createElement("form");
  form.method = "post";
  form.action = data.launchUrl;
  form.target = "office_frame";
  for (const [name, value] of [["access_token", data.accessToken], ["access_token_ttl", data.accessTokenTtl]]) {
    const input = document.createElement("input");
    input.type = "hidden";
    input.name = name;
    input.value = String(value);
    form.appendChild(input);
  }
  document.body.appendChild(form);
  form.submit();
</script>`;

createServer((request, response) => {
  if (request.url === "/healthz") {
    response.writeHead(200).end("ok");
    return;
  }
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page);
}).listen(port, "127.0.0.1");
