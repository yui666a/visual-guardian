import { createServer } from "node:http";

// 引数を --sleep= のほかは見ないのは、Job の args に本物の撮影ジョブと同じモードと引数（prepare など）が来るため
const arg = process.argv.slice(2).find((a) => a.startsWith("--sleep="));
const value = arg?.slice("--sleep=".length) ?? "0";
const seconds = /^\d+$/.test(value) ? Number(value) : NaN;
if (!(seconds <= 3600)) {
  console.error(`--sleep は 0〜3600 の整数で指定してください: ${arg}`);
  process.exit(2);
}
const port = process.env.PORT;
if (port !== undefined && port !== "" && !(/^\d+$/.test(port) && Number(port) <= 65535)) {
  console.error(`PORT は 0〜65535 の整数で指定してください: ${port}`);
  process.exit(2);
}
if (port) {
  const server = createServer((_req, res) => res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("ok"));
  server.listen(Number(port), () => console.log(`listening on ${server.address().port}`));
  process.once("SIGTERM", () => server.close());
} else {
  setTimeout(() => console.log("ok"), seconds * 1000);
}
