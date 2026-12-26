/** 確かめた利用者。sub は、ログインの方法ごとに接頭辞（accounts.google.com:・mattermost:・local:）が違う */
export type WebUser = Readonly<{ sub: string; email: string }>;

/** 計画 2.1-1 の画面からの triggeredBy の形 */
export const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+$/;
