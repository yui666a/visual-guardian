import { createServer } from "node:http";
import { VIEWPORTS } from "@vg/shared/config";
import { z } from "zod";

if (process.argv.includes("--self-check")) {
  console.log(`ok ${Object.keys(VIEWPORTS).join(",")}`);
} else {
  // z.coerce を使わないのは、空の PORT が 0（空いているポート）になり、黙って別のポートで待ち受けるため
  const port = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().max(65535)).default(8080).safeParse(process.env.PORT);
  if (!port.success) {
    console.error(`PORT は 0〜65535 の整数で指定してください: ${process.env.PORT}`);
    process.exit(1);
  }
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("ok");
  });
  server.listen(port.data, () => {
    const address = server.address();
    console.log(`listening on ${typeof address === "object" && address ? address.port : address}`);
  });
  process.once("SIGTERM", () => server.close());
}
