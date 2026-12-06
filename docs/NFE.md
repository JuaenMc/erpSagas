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

## 5. Fase 2 — Integração ERP, Etiqueta 100×150, Backup Drive e Go-Live em Produção

### 5.1 Endpoints Fiscais e de Expedição (ERP Admin + Loja)

| Rota | Auth | Finalidade |
| :--- | :--- | :--- |
| `POST /api/admin/orders/:id/emit-nfe` | JWT Admin | Monta `EmitirNFePayload` a partir do Neon, transmite à SEFAZ, grava `nfeKey44`/`nfeProtocol`/`nfeXml`/`nfeDanfeBase64`, audita em `AuditLog` e dispara backup Drive assíncrono. Retorna `409` se já emitida. |
| `GET /api/admin/orders/:id/nfe.xml` | JWT Admin | Download do XML autorizado (`<chave44>.xml`). |
| `GET /api/admin/orders/:id/nfe.pdf` | JWT Admin | Visualização/download do DANFE PDF. |
| `GET /api/admin/orders/:id/label.zpl` | JWT Admin | Etiqueta única 100×150mm (800×1200 dots @203dpi, Zona A ~105mm + Zona B ~45mm em ZPL nativo com Code128 + QR; fallback 2ª etiqueta se Zona A > 840 dots). |
| `GET /api/admin/orders/:id/label.pdf` | JWT Admin | Etiqueta única 100×150mm em PDF (fallback 2ª página se Zona A > 105mm). |
| `GET /api/orders/:id/danfe` | Cliente dono / Guest Token / Admin | Download do DANFE real na loja `sagas.moda` (somente quando `nfeKey44` existir; retorna `404` antes disso). |

### 5.2 Backup Fiscal de 5 Anos no Google Drive (Grátis)

O serviço `server/services/nfe/backupDrive.ts` envia `<chave44>.xml` e `<chave44>-danfe.pdf` de forma assíncrona (com fila de retry simples; nunca bloqueia a emissão se o Drive falhar) e grava `driveFileId` e `driveDanfeFileId` no `Order`:

1. No Google Cloud Console, crie uma **Service Account** e gere a chave JSON.
2. Ative a **Google Drive API** no projeto.
3. No Google Drive, crie uma pasta (ex: `SAGAS-NFE-BACKUP-5ANOS`) e compartilhe como **Editor** com o `client_email` da Service Account.
4. Configure no ambiente do servidor (ou `.env.local`, nunca no Git):
   - `GOOGLE_SERVICE_ACCOUNT_JSON` (conteúdo JSON da Service Account ou caminho para o arquivo `.json` fora do Git)
   - `DRIVE_FOLDER_ID` (ID da pasta compartilhada)
5. Valide a conectividade real antes do go-live com o teste automatizado:

```bash
npm run drive:test
```

O script `server/services/nfe/drive-test.ts` envia 1 arquivo temporário (`TESTE-drive-check-<timestamp>.txt`) para `DRIVE_FOLDER_ID`, confirma o `fileId` retornado pela Google Drive API v3 e remove o arquivo imediatamente via `DELETE`. Caso as variáveis ainda não estejam configuradas localmente, o comando exibe quais envs faltam sem falhar com stack obscuro.

### 5.3 Cadeia de Certificados ICP-Brasil (`certs/icp-brasil-chain.pem`)

Em **produção** (`NFE_ENV=production`), `config.ts` e `transmit.ts` exigem `rejectUnauthorized: true` e carregam a cadeia oficial ICP-Brasil a partir de `certs/icp-brasil-chain.pem` (ou `NFE_ICP_CA_PATH`).

O arquivo **`certs/icp-brasil-chain.pem`** já está instalado e validado no repositório com os **186 certificados oficiais ativos do repositório do ITI** (`ACcompactado.zip`), incluindo:
- **6 AC Raiz Brasileira** (autoassinadas): `ICP-Brasilv5`, `ICP-Brasilv6`, `ICP-Brasilv7`, `ICP-Brasilv10`, `ICP-Brasilv11` e `ICP-Brasilv12`;
- **180 ACs Intermediárias oficiais** (incluindo `AC SOLUTI SSL EV G4`, `AC-SERPRO-SSLv1-v10`, `AC-Certisign-ICP-Brasil-SSL-EV-G4`, `AC-VALID-SSL-EV`, `ACIMPRENSAOFICIALRFBSSL`, etc.).

#### Validação da Cadeia (OpenSSL + Vitest)

```bash
# 1) Validação TLS real contra o endpoint de produção da SEFAZ-SP (somente handshake TLS, sem envio de NF-e)
openssl s_client -connect nfe.fazenda.sp.gov.br:443 -servername nfe.fazenda.sp.gov.br \
  -CAfile certs/icp-brasil-chain.pem -verify_return_error < /dev/null
# Resultado esperado: Verify return code: 0 (ok)

# 2) Se atualizar a partir de um pacote PKCS#7 (.p7b) oficial do ITI:
openssl pkcs7 -inform DER -in icpbrasil.p7b -print_certs -out certs/icp-brasil-chain.pem

# 3) Se atualizar a partir do pacote oficial completo ACcompactado.zip do ITI:
#    http://acraiz.icpbrasil.gov.br/credenciadas/CertificadosAC-ICP-Brasil/ACcompactado.zip
#    (extrair os .crt em pasta temporária, concatenar em PEM em certs/icp-brasil-chain.pem e remover os temporários)

# 4) Validação automatizada da cadeia X509 e dos gates de produção:
npx vitest run server/services/nfe/__tests__/nfe-gate-drive.test.ts
```

> [!IMPORTANT]
> Nunca versionar `.pfx`, `.p12`, chaves privadas ou senhas em `certs/`. Apenas certificados **públicos** de Autoridades Certificadoras (`icp-brasil-chain.pem`) podem ficar em `certs/`.

### 5.4 Checklist Obrigatório de Go-Live para Produção

A virada para produção é **travada em runtime**: `NFE_ENV="production"` só é aceito quando **`NFE_ALLOW_PRODUCTION="true"`** também está definido explicitamente **e** o arquivo `certs/icp-brasil-chain.pem` (ou `NFE_ICP_CA_PATH`) existe. Antes de ativar ambas as variáveis, conclua todos os itens abaixo:

- [x] **Cadeia ICP-Brasil instalada e validada:** `certs/icp-brasil-chain.pem` presente no repositório (186 certificados oficiais ITI — AC Raiz v5/v10/v11/v12 + intermediárias), validado com `openssl verify` + `openssl s_client -CAfile certs/icp-brasil-chain.pem -connect nfe.fazenda.sp.gov.br:443` (`Verify return code: 0 (ok)`) e coberto por `nfe-gate-drive.test.ts` (TLS `rejectUnauthorized: true`).
- [x] **Gates de segurança validados em teste:** `npx vitest run server/services/nfe/__tests__/nfe-gate-drive.test.ts server/services/nfe/__tests__/nfe-phase2.test.ts` confirma bloqueio de `NFE_ENV=production` sem `NFE_ALLOW_PRODUCTION=true` e bloqueio quando `icp-brasil-chain.pem` está ausente.
- [ ] **Validação contábil:** Contador validou **CRT** (`4` MEI conforme NT 2024.001 ou `1` Simples Nacional), **CFOP** (`5102` interna / `6102` interestadual), **CSOSN** (`102`/`103`) e **NCM** de todos os produtos cadastrados.
- [ ] **Credenciamento SEFAZ + Numeração:** CNPJ + Inscrição Estadual habilitados para emissão de NF-e modelo 55 em **Produção** na SEFAZ-SP, e sequência numérica alinhada (`NFE_INITIAL_NUMBER` / `NFE_SERIE`).
- [ ] **Certificado A1 renovado + senha nova:** Novo `.pfx` instalado fora do repositório (`NFE_PFX_PATH` local ou `NFE_PFX_BASE64` no Render) e senha rotacionada (`NFE_PASSWORD`) nos secrets do servidor (nunca no Git).
- [ ] **Backup 5 anos validado com credenciais reais:** Configurar `GOOGLE_SERVICE_ACCOUNT_JSON` + `DRIVE_FOLDER_ID` no ambiente, rodar **`npm run drive:test`** confirmando upload (`TESTE-drive-check-*.txt`), retorno do `fileId` e `DELETE` automático, e confirmar gravação de `driveFileId` no Neon após emissão em homologação.
- [ ] **Ativação controlada:** Somente após todos os itens acima concluídos, definir `NFE_ENV="production"` e `NFE_ALLOW_PRODUCTION="true"`.
- [ ] **Teste piloto real:** Emitir **1 NF-e real de valor baixo** (ex: R$ 1,00–R$ 5,00), consultar a chave de 44 dígitos no Portal Nacional da NF-e, verificar o DANFE sem marca de homologação, confirmar o backup no Google Drive e cancelar a nota teste dentro do prazo legal (24h em SP) se aplicável.

#### Controle de Numeração na Virada para Produção (`NFE_INITIAL_NUMBER` e `NFE_SERIE`)

- Se o CNPJ **nunca emitiu NF-e modelo 55 em produção** na série `1`, mantenha `NFE_SERIE="1"` e `NFE_INITIAL_NUMBER="1"` (padrão).
- Se o CNPJ **já emitiu NF-e anteriormente em outro sistema** na série `1`, configure **`NFE_INITIAL_NUMBER`** com o próximo número livre (ex: se a última nota emitida foi `42`, defina `NFE_INITIAL_NUMBER="43"`) **ou** utilize uma nova série (ex: `NFE_SERIE="2"`), evitando rejeições SEFAZ **`204` (Duplicidade de NF-e)** e **`539` (Duplicidade com diferença na Chave de Acesso)**.
- Caso já existam notas de homologação gravadas no banco, confirme antes da virada se a numeração de produção inicia limpa na série escolhida.

#### Tabela de Referência de NCMs — Vestuário (Apoio à Validação Contábil)

> [!NOTE]
> Os códigos abaixo servem apenas como **referência inicial de vestuário** (Capítulos 61 = malha e 62 = tecido plano) para acelerar a conferência com o contador. **Sempre valide o NCM exato de cada peça/composição antes do go-live em produção.**

| Categoria / Peça | Malha (Cap. 61) | Tecido Plano (Cap. 62) | Observação |
| :--- | :---: | :---: | :--- |
| Camisetas / T-shirts (algodão) | `61091000` | — | Padrão atual em `NFE_NCM_PADRAO` |
| Camisetas / Regatas (outras matérias têxteis / sintético) | `61099000` | — | Poliéster, viscose, poliamida |
| Vestidos femininos (algodão) | `61044200` | `62044200` | `61044200` é fallback de `products.ts` |
| Vestidos femininos (fibras sintéticas / artificiais) | `61044300` / `61044400` | `62044300` / `62044400` | Confirmar composição predominante |
| Blusas / Camisas femininas (algodão / sintético) | `61061000` / `61062000` | `62063000` / `62064000` | Malha vs tecido plano |
| Calças / Shorts femininos (algodão / sintético) | `61046200` / `61046300` | `62046200` / `62046300` | Inclui jeans (`62046200`) |
| Saias (algodão / sintético) | `61045200` / `61045300` | `62045200` / `62045300` | Confirmar tecido |
| Conjuntos femininos (algodão / sintético) | `61042200` / `61042300` | `62042200` / `62042300` | Ou emitir itens separados por peça |
| Vestuário para bebês (algodão / sintético) | `61112000` / `61113000` | `62092000` / `62093000` | Linha bebê até ~86 cm |
| Casacos / Moletons / Cardigãs | `61102000` / `61103000` | `62024000` / `62029000` | Algodão (`61102000`) / Sintético (`61103000`) |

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
