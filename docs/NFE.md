# Motor de Emissão NF-e — SAGAS.MODA / ERP SAGAS

> **Status Atual:** **Fase 1 (Somente Homologação)** — Motor isolado em `server/services/nfe/`, sem acoplamento a rotas públicas, UI do ERP, schema Prisma ou ambiente de produção.

---

## 1. Arquitetura e Contrato Estável

O módulo fiscal utiliza as bibliotecas open source **`nfewizard-io@3.0.0`** (assinatura A1 + comunicação SOAP/SEFAZ) e **`@nfewizard/danfe@1.1.0`** (geração de PDF do DANFE), completamente encapsuladas atrás de um adaptador com contrato fechado:

```text
server/services/nfe/
├── nfe.ts                  # Adaptador público estável (EXPORTA APENAS as 4 funções abaixo)
├── types.ts                # Tipos internos independentes da biblioteca externa
├── config.ts               # Carregamento de env, trava NFE_ENV=homologation, CFOP/IBGE
├── engine.ts               # Implementação interna com nfewizard-io + @nfewizard/danfe
├── teste-homologacao.ts    # Script CLI (npm run nfe:teste-homologacao)
└── __tests__/
    └── nfe-phase1.test.ts  # Testes automatizados da trava de ambiente, CFOP/CSOSN e DANFE
```

### Contrato Público (`server/services/nfe/nfe.ts`)

| Função | Entrada | Retorno |
| :--- | :--- | :--- |
| `emitirNFe(payload)` | `EmitirNFePayload` | `Promise<{ chave44, protocolo, xml, danfePdfBase64 }>` |
| `cancelarNFe(chave44, justificativa)` | chave 44 dígitos + justificativa (15–255 chars) | `Promise<{ protocolo }>` |
| `cartaCorrecao(chave44, texto)` | chave 44 dígitos + texto (15–1000 chars) | `Promise<{ protocolo }>` |
| `consultarNFe(chave44)` | chave 44 dígitos | `Promise<ConsultaNFeStatus>` |

Regras fiscais configuradas para emitente MEI / Simples Nacional:
- **Regime Tributário:** `CRT = 1` (Simples Nacional)
- **CSOSN:** `102` (padrão) ou `103`, configurável via `NFE_CSOSN` ou por item/nota
- **CFOP automático pela UF de destino:**
  - Mesma UF do emitente → `CFOP 5102` (`idDest = 1`, operação interna)
  - UF diferente do emitente → `CFOP 6102` (`idDest = 2`, operação interestadual)
- **DANFE:** gerado exclusivamente por `@nfewizard/danfe` (`NFE_GerarDanfe`), que insere automaticamente a faixa `AMBIENTE DE HOMOLOGAÇÃO - NF-E SEM VALOR FISCAL` quando `tpAmb = 2`.

---

## 2. Segurança e Variáveis de Ambiente

> [!CAUTION]
> **O certificado digital A1 (`.pfx` / `.p12`) e sua senha NUNCA devem ser commitados no repositório.**
> Os padrões `*.pfx`, `*.p12`, `certificado.pfx`, `.env*` e `tmp/` estão bloqueados no `.gitignore`.

Configure as variáveis no arquivo local **`.env.local`** (não versionado):

```env
NFE_ENV="homologation"
NFE_PFX_PATH="C:/caminho/seguro/fora-do-repo/certificado-a1.pfx"
NFE_PASSWORD="SENHA_DO_CERTIFICADO_A1"

NFE_CNPJ="00000000000000"
NFE_IE="000000000000"
NFE_RAZAO_SOCIAL="RAZAO SOCIAL COMPLETA MEI"
NFE_FANTASIA="SAGAS MODA"

NFE_ENDERECO_LOGRADOURO="Rua Exemplo"
NFE_ENDERECO_NUMERO="100"
NFE_ENDERECO_COMPLEMENTO=""
NFE_ENDERECO_BAIRRO="Centro"
NFE_ENDERECO_CIDADE="Sao Paulo"
NFE_ENDERECO_CMUN="3550308"
NFE_ENDERECO_UF="SP"
NFE_ENDERECO_CEP="01001000"
NFE_ENDERECO_FONE="11999999999"

NFE_NCM_PADRAO="61091000"
NFE_CSOSN="102"
NFE_SERIE="1"
```

### Trava de Homologação em Runtime (Fase 1)
A função `assertHomologationOnly()` em `server/services/nfe/config.ts` lança erro imediatamente (`throw`) se `NFE_ENV !== 'homologation'`. Além disso, `tpAmb = 2` é fixado em código durante a Fase 1, impedindo qualquer envio acidental à SEFAZ de Produção.

---

## 3. Como Executar o Teste de Homologação

Com `.env.local` preenchido e o certificado A1 válido no caminho de `NFE_PFX_PATH`:

```bash
# Bateria completa: 3 emissões (CFOP 5102 + 6102 + 5102), 1 consulta, 1 CC-e, 1 cancelamento
npm run nfe:teste-homologacao

# Emissão rápida de apenas 1 NF-e de teste
npm run nfe:teste-homologacao -- --single
```

Os arquivos XML (`<chave44>.xml`) e DANFE PDF (`<chave44>-danfe.pdf`) são salvos em `tmp/nfe-teste/` (pasta ignorada pelo Git).

---

## 4. Como Renovar o Certificado Digital A1 (`.pfx`)

O certificado e-CNPJ A1 tem validade de **12 meses**. Configure um alerta para renovação com **30 dias de antecedência**:

1. **Emita o novo A1** junto à Autoridade Certificadora (AC) vinculada ao mesmo CNPJ emissor.
2. **Armazene o arquivo `.pfx` fora do repositório Git:**
   - Localmente: diretório protegido com permissão restrita ao usuário (ex: `C:\certs\sagas-a1-2027.pfx`).
   - Em servidor (Render / VPS / Cloud): injete o certificado via Secret File montado em volume seguro (ex: `/etc/secrets/certificado-a1.pfx`) ou secret manager (KMS/Vault), nunca na imagem Docker ou no repositório.
3. **Atualize as variáveis de ambiente:**
   - Atualize `NFE_PFX_PATH` e `NFE_PASSWORD` no `.env.local` (desenvolvimento) ou no painel de Secrets do servidor.
4. **Valide antes de expirar o antigo:**
   - Em homologação: execute `npm run nfe:teste-homologacao -- --single` e confirme retorno `cStat=100` (`Autorizado uso da NF-e`).
5. **Descarte seguro:**
   - Após confirmar operação normal com o novo certificado, remova o arquivo `.pfx` vencido do disco e revogue a senha antiga.

---

## 5. Como Virar para Produção (Fase 2 — Futuro)

> [!IMPORTANT]
> **Não execute estes passos na Fase 1.** A promoção para produção exige credenciamento prévio na SEFAZ da UF e implementação dos controles da Fase 2.

Checklist obrigatório antes de habilitar produção:
1. **Credenciamento SEFAZ:** Confirmar habilitação do CNPJ + Inscrição Estadual para emissão de NF-e modelo 55 em ambiente de Produção na SEFAZ da UF emissora.
2. **Controle Sequencial de Numeração (`nNF`):** Implementar sequência atômica/transacional no banco Neon PostgreSQL (evitando rejeição de duplicidade e saltos sem inutilização).
3. **Liberação Controlada do Guard:** Atualizar `config.ts` e `engine.ts` para aceitar `NFE_ENV=production` (`tpAmb = 1`) somente mediante confirmação explícita de configuração e persistência em `Order` (`nfeKey44`, `nfeNumber`, `nfeProtocol`).
4. **Guarda Legal de XMLs (5 anos):** Implementar backup automático dos XMLs autorizados (`nfeProc`) e eventos (cancelamento/CC-e) em armazenamento durável (ex: Google Drive / Object Storage) conforme obrigação fiscal.
5. **Integração ERP & Logística (Fase 2):** Expor endpoint autenticado no ERP (`requireAdmin`), botão de emissão no painel administrativo e vinculação do DANFE / chave na etiqueta 100×150.
6. **Remoção do nome de homologação:** Em produção (`tpAmb = 1`), usar o `destinatario.nome` real do pedido e descrição real de cada item (`item.descricao`), removendo as literais obrigatórias de homologação.

---

## 6. Plano B — Gatilho de Migração para NFePHP

A biblioteca `nfewizard-io` foi intencionalmente isolada atrás do adaptador `server/services/nfe/nfe.ts` para mitigar risco de manutenção open source diante de mudanças regulatórias da SEFAZ (ex: Notas Técnicas de IBS/CBS / Reforma Tributária).

### Gatilho Objetivo
- **Condição:** **30+ dias sem atualização/release da `nfewizard-io`** após a publicação ou entrada em vigor de uma **Nota Técnica (NT) obrigatória da SEFAZ** que cause rejeição em homologação ou produção.

### Procedimento de Migração (Zero Refatoração no ERP)
1. Subir um microserviço/sidecar enxuto em PHP utilizando **`nfephp-org/sped-nfe`** (biblioteca referência de mercado com atualizações contínuas de NTs).
2. Substituir exclusivamente a implementação interna em **`server/services/nfe/engine.ts`** para chamar a ponte NFePHP via HTTP interno autenticado (ou CLI isolado), mantendo **100% inalteradas** as assinaturas e tipos de **`server/services/nfe/nfe.ts`**:
   - `emitirNFe(payload)` → `{ chave44, protocolo, xml, danfePdfBase64 }`
   - `cancelarNFe(chave44, justificativa)` → `{ protocolo }`
   - `cartaCorrecao(chave44, texto)` → `{ protocolo }`
   - `consultarNFe(chave44)` → `ConsultaNFeStatus`
3. Reexecutar a bateria `npm run nfe:teste-homologacao` e a suíte `vitest` antes de promover.
4. O restante do ERP (rotas, pedidos, painel e etiquetas) **não precisa ser alterado**.
