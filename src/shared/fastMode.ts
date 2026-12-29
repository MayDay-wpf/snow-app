export function supportsFastMode(requestMethod: string, model: string): boolean {
  return (
    requestMethod === "responses" ||
    requestMethod === "anthropic" ||
    (requestMethod === "chat" && /(?:^|\/)gpt-\d[^/]*$/i.test(model.trim()))
  );
}
