# ビルドの文脈はリポジトリのルート: docker build -f packages/web/Dockerfile .
FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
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
  && pnpm install --frozen-lockfile --prod --filter "@vg/web..."
COPY packages/shared/src packages/shared/src
COPY packages/web/src packages/web/src
USER node
CMD ["node", "packages/web/src/app.ts"]
