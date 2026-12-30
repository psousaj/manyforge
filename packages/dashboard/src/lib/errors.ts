import { toast } from "vue-sonner";
import { isApiError } from "@/api";
import { egressWasSaved } from "@/lib/egress";

/** Short pt-BR explanations for the API's fixed codes; the code itself is always shown too. */
const MESSAGES: Record<string, string> = {
  network_error: "Sem resposta do servidor. Verifique a conexão.",
  invalid_response: "O servidor respondeu num formato inesperado.",
  unauthorized: "Sessão encerrada. Entre novamente.",
  forbidden: "Operação não permitida.",
  project_not_found: "Projeto não encontrado.",
  artifact_not_found: "Esse digest não existe neste projeto.",
  preview_not_found: "Preview não encontrado (expirado ou apagado).",
  preview_slug_taken: "Esse endereço já pertence a outro projeto. Escolha outro.",
  preview_slug_invalid: "Endereço de preview inválido.",
  preview_slug_reserved: "Esse endereço é reservado.",
  site_slug_invalid: "Endereço inválido.",
  site_slug_reserved: "Esse endereço é reservado.",
  site_slug_taken: "Esse endereço já está em uso por outro projeto.",
  stale_current: "A versão no ar mudou desde a última leitura. Atualize e tente de novo.",
  digest_not_publishable: "Esse digest não tem preview. Crie um preview ou use a publicação direta.",
  digest_not_published: "Só é possível reverter para uma versão que já esteve no ar.",
  digest_not_retained: "Essa versão não está mais guardada.",
  rollout_in_progress: "Já há uma implantação em andamento neste projeto.",
  health_check_failed: "A nova versão falhou na verificação de saúde. A versão no ar não mudou.",
  env_incomplete: "Faltam variáveis de ambiente obrigatórias.",
  env_revision_conflict: "As variáveis mudaram desde a última leitura. Atualize e tente de novo.",
  env_name_managed: "DATABASE_URL é gerenciada pela plataforma.",
  env_name_conflict: "O projeto já define DATABASE_URL. Remova-a antes de criar o banco.",
  invalid_env: "Nome ou valor de variável inválido.",
  env_limit_exceeded: "Limite de 64 variáveis por escopo.",
  env_unavailable: "Variáveis de ambiente indisponíveis neste servidor.",
  runtime_capacity: "Sem capacidade no servidor para iniciar a instância agora.",
  runtime_unavailable: "Este servidor não executa apps dinâmicos.",
  too_many_previews: "Muitos previews iniciados em pouco tempo. Aguarde.",
  too_many_uploads: "Muitos envios simultâneos. Aguarde alguns segundos.",
  static_mode_disabled: "O servidor está em modo desativado: não aceita novos envios nem publicações.",
  storage_unavailable: "Armazenamento indisponível. Tente de novo.",
  artifact_too_large: "Artefato grande demais.",
  dynamic_hosting_disabled: "Este servidor só hospeda artefatos estáticos.",
  runtime_descriptor_invalid: "O .manyforge/runtime.json do artefato é inválido.",
  app_database_reset_failed: "Falha ao esvaziar o banco antes da primeira publicação. Nada foi ao ar; publique de novo.",
  app_database_capacity: "Sem espaço para a cota deste banco.",
  app_database_unavailable: "Bancos de dados indisponíveis neste servidor.",
  app_database_provisioning_failed: "Falha ao criar o banco.",
  app_database_provisioning_timeout: "A criação do banco ainda está em andamento. Repita para aguardar.",
  auth_unavailable: "ManyForge Auth indisponível neste servidor.",
  auth_not_enabled: "Ative o Auth antes de configurar provedores.",
  auth_conflict: "O Auth foi alterado por outra requisição. Atualize.",
  auth_provisioning_failed: "Falha ao provisionar o Auth.",
  auth_provisioning_timeout: "O provisionamento do Auth ainda está em andamento. Repita para aguardar.",
  domains_unavailable: "Domínios próprios não estão habilitados neste servidor.",
  domain_taken: "Esse domínio já pertence a outro projeto.",
  domain_limit: "Limite de domínios atingido.",
  invalid_hostname: "Nome de host inválido.",
  reserved_hostname: "Esse nome é reservado pela plataforma.",
  primary_exists: "O projeto já tem um domínio principal.",
  primary_in_use: "Remova os outros domínios antes do principal.",
  primary_required: "O domínio principal não pode ser rebaixado.",
  domain_not_active: "Só um domínio ativo pode virar principal.",
  confirmation_required: "A confirmação não confere com o id do projeto.",
  project_deletion_failed: "A exclusão parou no meio. Repita para concluir.",
  project_deletion_timeout: "A exclusão ainda está em andamento. Repita para aguardar.",
  invalid_request: "Requisição inválida.",
  not_found: "Este servidor não tem esse recurso. Atualize o ManyForge.",
  internal_error: "Erro interno do servidor.",
};

export function describeError(error: unknown): { title: string; description: string } {
  if (isApiError(error)) {
    const known = MESSAGES[error.code];
    const status = error.status ? ` (HTTP ${error.status})` : "";
    if (egressWasSaved(error)) {
      const reason = error.code === "runtime_unavailable" ? "O servidor não conseguiu trocar a máquina virtual agora." : (known ?? error.message);
      return { title: "Escolha salva, mas não aplicada ao app no ar.", description: `${reason} ${error.code}${status}` };
    }
    const serverMessage = known && error.message !== error.code ? `: ${error.message}` : "";
    return { title: known ?? error.message, description: `${error.code}${status}${serverMessage}` };
  }
  if (error instanceof Error) return { title: error.message, description: "" };
  return { title: "Erro inesperado", description: "" };
}

/** Shows an API failure as a toast: the fixed code and the server's fixed message. */
export function toastError(error: unknown): void {
  if (error instanceof DOMException && error.name === "AbortError") return;
  if (isApiError(error) && error.status === 401) return; // the router sends the operator to the login
  const { title, description } = describeError(error);
  toast.error(title, description ? { description } : undefined);
}
