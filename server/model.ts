import OpenAI from "openai";

export const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";

export function usingLocalApi(): boolean {
  return process.env.LOCAL_API?.toLowerCase() === "true";
}

export function getModelClient(): OpenAI {
  const apiKey = process.env.DEEPSEEK_API_KEY;

  if (usingLocalApi()) {
    return new OpenAI({
      apiKey: "123456",
      baseURL: process.env.LOCAL_API_BASE_URL || "http://localhost:1235/v1",
    });
  }

  if (!apiKey) throw new Error("请在 .env 中设置 DEEPSEEK_API_KEY 后重启服务。");
  return new OpenAI({ apiKey, baseURL: "https://api.deepseek.com" });
}
