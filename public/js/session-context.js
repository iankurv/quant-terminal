let userId = null;
export const sessionUserId = () => userId;
export function setSessionUserId(id) { userId = typeof id === "string" && id ? id : null; }
export const sessionHeaders = () => userId ? { "x-qt-user": userId } : {};
