# 手元の docker compose（compose.yaml）で動かす vg のイメージ。ビルドは local/build.sh（文脈はリポジトリのルート）。
# 本番の 2 つの Dockerfile を使わないのは、手元の実行役が落ちた実行を pid で見分けるので、画面・実行役・ブラウザが同じコンテナに要るため（本番は撮影と画面で別のイメージ）
ARG BASE_IMAGE=vg-capture-base:local

FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/capture/package.json packages/capture/
COPY packages/web/package.json packages/web/
RUN --mount=type=secret,id=ca,required=false \
  if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi \
  && pnpm install --frozen-lockfile --prod --filter "@vg/capture..." --filter "@vg/web..."
# 手元用の入口（packages/web/local）と設定を写さないのは、ルートの .dockerignore（本番のイメージに入るものの許可リスト）を変えず、実サイトの設定をイメージの層に入れないため。compose.yaml が読み取り専用でマウントする
COPY packages/shared/src packages/shared/src
COPY packages/capture/src packages/capture/src
COPY packages/web/src packages/web/src

FROM ${BASE_IMAGE}
WORKDIR /app
COPY --from=deps /app /app
RUN cd packages/capture && node --input-type=module -e "import { chromium } from 'playwright'; const b = await chromium.launch(); await b.close();"
# 空の名前付きボリュームは、最初のマウントでこのフォルダの持ち主を引き継ぐ
RUN mkdir /data && chown pwuser:pwuser /data
USER pwuser
CMD ["node", "packages/web/local/main.ts"]
