import { isApiError } from "@/api";
import { describeError } from "@/lib/errors";

/** Login answers, in the operator's words. The password is never kept after the request. */
export function loginFailureMessage(error: unknown): string {
  if (isApiError(error)) {
    if (error.status === 401) return "Senha incorreta.";
    if (error.status === 429 || error.status === 423) {
      const wait = error.retryAfterSeconds ? ` Aguarde cerca de ${Math.ceil(error.retryAfterSeconds / 60)} min.` : "";
      return `Login bloqueado por excesso de tentativas, tente mais tarde.${wait}`;
    }
    if (error.status === 404) return "O login do painel está desativado neste servidor (defina MANYFORGE_OPERATOR_PASSWORD ou MANYFORGE_OPERATOR_PASSWORD_HASH).";
  }
  const { title, description } = describeError(error);
  return description ? `${title} (${description})` : title;
}
