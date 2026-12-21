<script setup lang="ts">
import { BookOpenIcon, ExternalLinkIcon } from "@lucide/vue";
import { computed } from "vue";
import type { AuthConfig } from "@/api/schemas";
import CodeBlock from "@/components/CodeBlock.vue";
import CopyValue from "@/components/CopyValue.vue";
import { AUTH_BASE_PATH, AUTH_ENDPOINTS, endpointUrl, SNIPPETS, SSR_STATE_HEADER, SSR_USER_HEADER } from "@/lib/auth-guide";

/**
 * "Como usar no seu projeto": how the customer's own app uses ManyForge Auth. Shown whatever the
 * state, so it can be read before enabling; the absolute addresses appear once the API returned them.
 * Sources: docs/auth.md (routing, browser client, SSR headers and `@manyforge/auth/server`), packages/auth-client, docs/api.md.
 */
const props = defineProps<{ config: AuthConfig | null }>();
const authUrl = computed(() => props.config?.authUrl ?? null);
const ready = computed(() => props.config?.enabled === true && props.config.state === "ready");
</script>

<template>
  <section class="bg-card grid gap-5 rounded-lg border p-4" aria-labelledby="auth-guide-title">
    <div class="grid gap-1">
      <h2 id="auth-guide-title" class="flex items-center gap-2 text-base font-semibold"><BookOpenIcon class="size-4" aria-hidden="true" />Como usar no seu projeto</h2>
      <p class="text-muted-foreground max-w-prose text-sm">
        O Auth é o login das <strong class="text-foreground font-medium">pessoas que usam o site deste projeto</strong> (os clientes do seu cliente),
        não o login deste painel. Os usuários ficam num banco só deste projeto, mantido pela ManyForge, separado do banco do app.
      </p>
      <p v-if="config && !ready" class="border-warning/40 bg-warning/10 mt-1 rounded-md border px-3 py-2 text-sm">
        Enquanto o login não estiver ativado e pronto, <code class="font-mono text-xs">{{ AUTH_BASE_PATH }}</code> responde 404 e o cliente devolve
        <code class="font-mono text-xs">error.code "unavailable"</code>.
      </p>
    </div>

    <ol class="grid gap-6 [counter-reset:step]">
      <li class="guide-step">
        <h3><span>Os endereços ficam no próprio site</span></h3>
        <p>
          Tudo responde em <code>{{ AUTH_BASE_PATH }}</code> no mesmo domínio do site, nos previews também. O código do site usa caminhos relativos;
          não há URL base, chave nem client id para configurar no app.
        </p>
        <div v-if="authUrl" class="text-sm"><span class="text-muted-foreground">Endereço deste projeto: </span><CopyValue :value="authUrl" label="Copiar endereço do Auth" /></div>
        <ul class="divide-y rounded-md border text-sm">
          <li v-for="e in AUTH_ENDPOINTS" :key="e.path" class="grid gap-0.5 px-3 py-2 sm:grid-cols-[3.5rem_minmax(0,16rem)_1fr] sm:items-center sm:gap-3">
            <span class="font-mono text-xs font-medium">{{ e.method }}</span>
            <code class="min-w-0 truncate font-mono text-xs" :title="authUrl ? endpointUrl(authUrl, e.path) : `${AUTH_BASE_PATH}${e.path}`">{{ AUTH_BASE_PATH }}{{ e.path }}</code>
            <span class="text-muted-foreground text-xs">{{ e.purpose }}</span>
          </li>
        </ul>
        <p class="text-muted-foreground text-xs">
          Só <code>GET</code> e <code>POST</code>, sem CORS: chame a partir das páginas do próprio site. Login com Google ou GitHub só funciona no endereço do site,
          não nos previews; e-mail e senha funcionam nos dois, com sessões separadas.
        </p>
      </li>

      <li class="guide-step">
        <h3><span>Instale <code>@manyforge/auth</code></span></h3>
        <p>
          Um pacote só, instalado no projeto do site: <code>@manyforge/auth</code> é o cliente do navegador, uma camada fina sobre o cliente do Better Auth;
          <code>@manyforge/auth/server</code> lê no servidor quem está logado.
        </p>
        <CodeBlock :code="SNIPPETS.install" label="instalar o pacote" language="shell" />
        <CodeBlock :code="SNIPPETS.client" label="criar o cliente" language="ts" />
        <p class="text-muted-foreground text-xs">
          Num site Astro, importe o cliente dentro de um <code>&lt;script&gt;</code> do <code>.astro</code>: o Astro empacota sem passo extra. O
          <code>@manyforge/auth/server</code> fica no código do servidor (o frontmatter do <code>.astro</code> ou um handler), nunca num <code>&lt;script&gt;</code>.
        </p>
      </li>

      <li class="guide-step">
        <h3><span>Cadastro e login com e-mail e senha</span></h3>
        <CodeBlock :code="SNIPPETS.emailPassword" label="cadastro e login" language="ts" />
        <p class="text-muted-foreground text-xs">
          Nenhum método lança exceção: todos devolvem <code>{ data, error }</code>. Senha de 8 a 128 caracteres, sem verificação de e-mail.
          Cadastros: até 5 por minuto por endereço de rede.
        </p>
      </li>

      <li class="guide-step">
        <h3><span>Login com Google ou GitHub (opcional)</span></h3>
        <p>
          Crie um app OAuth no Google ou no GitHub, registre lá a <strong class="font-medium">URL de retorno</strong> mostrada em Provedores, acima, e salve aqui o
          Client ID e o Client secret desse app. Essas credenciais ficam só na ManyForge; o código do site não precisa delas.
        </p>
        <CodeBlock :code="SNIPPETS.social" label="login com provedor" language="ts" />
        <p class="text-muted-foreground text-xs">
          Se o endereço do site mudar (outro endereço do projeto ou um domínio próprio como principal), a URL de retorno muda junto: registre a nova no provedor.
        </p>
      </li>

      <li class="guide-step">
        <h3><span>Saber quem está logado</span></h3>
        <p><strong class="font-medium">No navegador</strong>, pergunte ao cliente:</p>
        <CodeBlock :code="SNIPPETS.browserSession" label="sessão no navegador" language="ts" />
        <p>
          <strong class="font-medium">No servidor</strong> (Astro SSR ou Elysia), não leia cookies nem chame <code>{{ AUTH_BASE_PATH }}</code>: use
          <code>getUser</code> com o <code>Request</code> do pedido. Ele é síncrono e devolve o usuário, já tipado, ou <code>null</code>.
        </p>
        <CodeBlock :code="SNIPPETS.ssrUser" label="usuário no servidor" language="ts" />
        <p id="auth-guide-trust" class="border-warning/40 bg-warning/10 rounded-md border px-3 py-2">
          Só confie nesse resultado com o app atrás da ManyForge, sem outro caminho até ele. <code>getUser</code> lê os cabeçalhos <code>{{ SSR_STATE_HEADER }}</code> e
          <code>{{ SSR_USER_HEADER }}</code>, que não são assinados: confere o formato, não a origem. A ManyForge apaga qualquer <code>x-manyforge-*</code> que venha do
          visitante; fora dela (um servidor de desenvolvimento, uma porta exposta ou outro proxy), qualquer um pode mandar esses cabeçalhos e se passar por qualquer usuário.
        </p>
        <p class="text-muted-foreground text-xs">
          Sem sessão, com o Auth desativado ou indisponível, <code>getUser</code> devolve <code>null</code>: trate como “ninguém logado” e não repita em laço.
        </p>
      </li>

      <li class="guide-step">
        <h3><span>Proteger páginas</span></h3>
        <p>Num app SSR, verifique o usuário antes de responder e mande quem não entrou para o login:</p>
        <CodeBlock :code="SNIPPETS.protectAstro" label="página protegida no Astro" language="astro" />
        <CodeBlock :code="SNIPPETS.protectServer" label="rota protegida no Elysia" language="ts" />
        <p class="text-muted-foreground text-xs">
          Num site estático, os arquivos publicados são públicos: o cliente do navegador só esconde partes da página. Para restringir conteúdo de verdade, sirva-o por um app SSR.
        </p>
      </li>

      <li class="guide-step">
        <h3><span>Sair</span></h3>
        <CodeBlock :code="SNIPPETS.signOut" label="sair" language="ts" />
      </li>

      <li class="guide-step">
        <h3><span>Variáveis de ambiente</span></h3>
        <p>
          Nenhuma no app. O segredo das sessões é gerado e guardado pela ManyForge para cada projeto. As variáveis <code>MANYFORGE_AUTH_*</code> são do servidor
          ManyForge (do operador), não do site: sem elas o Auth fica indisponível em todos os projetos.
        </p>
      </li>
    </ol>

    <div class="flex flex-wrap gap-x-4 gap-y-1 border-t pt-3 text-sm">
      <a href="/docs/agent-guide#optional-project-sign-in" target="_blank" rel="noopener" class="text-primary inline-flex min-h-11 items-center gap-1 underline-offset-4 hover:underline sm:min-h-0">
        Guia do agente: login do projeto<ExternalLinkIcon class="size-3.5" aria-hidden="true" />
      </a>
      <a href="/docs/api" target="_blank" rel="noopener" class="text-primary inline-flex min-h-11 items-center gap-1 underline-offset-4 hover:underline sm:min-h-0">
        API REST (rotas /auth)<ExternalLinkIcon class="size-3.5" aria-hidden="true" />
      </a>
      <span class="text-muted-foreground inline-flex items-center text-xs">Referência completa:&nbsp;<code class="font-mono">docs/auth.md</code>&nbsp;no repositório da ManyForge.</span>
    </div>
  </section>
</template>

<style scoped>
@reference "../../style.css";

.guide-step {
  @apply grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 text-sm;
  counter-increment: step;
}
.guide-step > h3 {
  @apply grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-2 font-medium;
}
.guide-step > h3::before {
  @apply bg-primary text-primary-foreground inline-grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold;
  content: counter(step);
}
.guide-step :where(p > code, h3 code, p > strong > code) {
  @apply bg-muted rounded px-1 font-mono text-xs;
}
</style>
