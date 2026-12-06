# Cloud Run の Job と service を、本物のイメージより先に作るためのスタブ（最初の構築だけで使う）。
# ビルドの文脈はリポジトリのルート: docker buildx build --platform linux/amd64 -f packages/stub/Dockerfile -t <AR>/vg-capture:stub -t <AR>/vg-web:stub --push .
# Job の command と service の CMD が本物のイメージと同じパスを指すので、同じスクリプトを両方の場所に置く
FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
COPY packages/stub/stub.js packages/capture/src/main.ts
COPY packages/stub/stub.js packages/web/src/app.ts
USER node
CMD ["node", "packages/web/src/app.ts"]
