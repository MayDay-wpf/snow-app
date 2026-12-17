export type AuxiliaryRequestOptions = {
  baseUrlMode?: "auto" | "custom";
  authType?:
    "auto" | "none" | "bearer" | "x-api-key" | "api-key" | "x-goog-api-key";
  method?: "POST" | "PUT" | "PATCH" | "GET";
  customHeaderSchemeId?: string;
  headers?: Record<string, string>;
  paramOverride?: Record<string, unknown>;
};

export const allowsEmptyKey = (options?: AuxiliaryRequestOptions): boolean =>
  options?.authType === "none";
