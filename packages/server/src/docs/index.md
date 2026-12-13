# ManyForge

ManyForge hospeda **sites estáticos já compilados** (a saída de `astro build`, o diretório `dist/`) em um único servidor, pensado para ser operado por **agentes de IA**: um agente envia os arquivos, o cliente revisa uma **prévia**, e só depois o site é **publicado**. Nada é reconstruído na publicação: o site no ar é, byte a byte, o artefato que foi aprovado.

## O fluxo

1. O agente cria um projeto e envia os arquivos compilados. O envio gera um **digest** (SHA-256 do conteúdo), que identifica aquele artefato de forma imutável.
2. O agente cria uma **prévia** com validade e entrega o link ao cliente.
3. O dono do site aprova **aquele** digest.
4. O agente **publica** o digest aprovado. Se algo der errado, faz **rollback** para uma versão anterior.

## Como usar

| Quero... | Vá para |
| --- | --- |
| Conectar um agente (Claude, opencode, ChatGPT ou outro cliente MCP) | [MCP: conectar e usar]({{DOCS}}/mcp) |
| Entender o que o agente deve fazer, passo a passo e erro a erro | [Guia do agente]({{DOCS}}/agent-guide) |
| Automatizar por scripts com a API REST | [API REST]({{DOCS}}/api) |

O endereço do servidor MCP deste ManyForge é `{{MCP_URL}}`. Clientes MCP modernos só precisam dessa URL: eles descobrem o login OAuth sozinhos, sem copiar tokens.

## Garantias

- **Só arquivos estáticos.** O ManyForge nunca executa código do site nem compila código-fonte.
- **Publicar é uma decisão separada.** Enviar e pré-visualizar não tornam nada público.
- **Versões imutáveis.** Cada digest é gravado uma vez; publicar e reverter apenas movem um ponteiro.
- **Acesso explícito.** Você escolhe, na tela de consentimento, se o agente recebe acesso a tudo ou a um único projeto, e pode revogar a qualquer momento.

## Para agentes

O texto que o agente lê está em [`/docs/agent-guide.md`]({{DOCS}}/agent-guide.md) (Markdown puro) e é exatamente o que a ferramenta `get_guide` e o recurso `manyforge://guide/agent` devolvem.
