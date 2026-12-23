# ビルドの文脈はリポジトリのルート: docker build -f packages/capture/Dockerfile --build-arg BASE_REPO=<Artifact Registry のリポジトリ> .
# Artifact Registry に届かない手元では、Dockerfile.base を手元でビルドしたイメージを渡す: --build-arg BASE_IMAGE=vg-capture-base:local
# BASE_REPO に既定値を置かないのは、プロジェクト ID を含み、公開リポジトリに書けないため（BuildKit の InvalidDefaultArgInFrom の警告はこのため）
ARG BASE_REPO
# scripts/build-base.sh が表示したダイジェストに PR で書き換える。最初のベースイメージを作るまでは仮の値で、このままではビルドできない
ARG BASE_DIGEST=sha256:0000000000000000000000000000000000000000000000000000000000000000
# 既定値を BASE_DIGEST から組むのは、本番のベースを、上の値を PR で書き換えて固定する管理のままにするため（deploy.sh は BASE_REPO だけを渡す）
ARG BASE_IMAGE=${BASE_REPO}/vg-capture-base@${BASE_DIGEST}

# ベースイメージ（Node 26、corepack 無し）で依存を入れないのは、npm を使わずに packageManager の版の pnpm を入れるため
FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/capture/package.json packages/capture/
COPY packages/web/package.json packages/web/
# TLS を中継する CA の下でビルドするときは、その CA を secret で渡す（NODE_EXTRA_CA_CERTS があるときだけ docker build --secret id=ca,src="$NODE_EXTRA_CA_CERTS"）。
# ARG や COPY で渡さないのは、CA がイメージの層に残るため
RUN --mount=type=secret,id=ca,required=false \
  if [ -f /run/secrets/ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/ca; fi \
  && pnpm install --frozen-lockfile --prod --filter "@vg/capture..."
COPY packages/shared/src packages/shared/src
COPY packages/capture/src packages/capture/src

FROM ${BASE_IMAGE}
WORKDIR /app
COPY --from=deps /app /app
# ベースイメージのブラウザがこの Playwright の版で起動することを、撮影と同じ headless の起動でビルドの時点で確かめる。
# 版がずれると、気づけるのがデプロイの疎通確認（Terraform の apply の後）になるため。
# ビルドの中は root なので sandbox を付けない（sandbox 付きの起動は、実行時の --self-check で確かめる）
RUN cd packages/capture && node --input-type=module -e "import { chromium } from 'playwright'; const b = await chromium.launch(); await b.close();"
# 撮るサイトの JS は信頼しない入力なので、root で動かさず、Chromium の sandbox を使う（https://playwright.dev/docs/docker ）
USER pwuser
CMD ["node", "packages/capture/src/main.ts"]
