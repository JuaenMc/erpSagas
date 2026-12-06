# Checklist Manual de Go-Live do Dono — SAGAS.MODA & ERP SAGAS

Este documento consolida **todas as ações que exigem intervenção direta do dono do produto** (contas externas, segredos, validações jurídicas/fiscais e dados reais de negócio) para colocar a loja **`sagas.moda`**, o painel **`erp.sagas.moda`** e a API **`erpsagas.onrender.com`** em operação segura.

> [!IMPORTANT]
> **Regras de Segurança:**
> - **Nunca** cole senhas, chaves privadas, tokens, arquivos `.pfx` ou JSON de Service Account em chats, issues ou commits Git.
> - **Gate de NF-e Produção:** Mantenha `NFE_ENV="homologation"` e `NFE_ALLOW_PRODUCTION="false"` até concluir integralmente os itens `[DEPLOY]`, `[VENDER]` e `[NF-e PROD]` abaixo.

---

## Tabela Resumo (Ordem de Execução)

| ORDEM | TAREFA DO DONO | ONDE (URL) | DEVOLVER PARA | BLOQUEIA | TEMPO | STATUS |
| :---: | :--- | :--- | :--- | :---: | :---: | :---: |
| **01** | Confirmar URL real do Neon + gerar `JWT_SECRET` e `PII_ENCRYPTION_KEY` | `https://console.neon.tech` | Render (`erpSagas`) | `[DEPLOY]` | 5 min | `[ ]` |
| **02** | Configurar Web Service e variáveis de ambiente no Render (`erpsagas.onrender.com`) + decidir plano Free vs Starter | `https://dashboard.render.com` | Render (`erpSagas`) + teste `/api/health` | `[DEPLOY]` | 15 min | `[ ]` |
| **03** | Configurar projeto Vercel do ERP Admin (`erp.sagas.moda`) sem `VITE_ERP_API_KEY` | `https://vercel.com/dashboard` | Vercel (`erpSagas`) | `[DEPLOY]` | 5 min | `[ ]` |
| **04** | Configurar projeto Vercel da Loja (`sagas.moda`) + DNS + `VITE_BACKEND_URL` + `VITE_PIX_KEY` (sem token MP) | `https://vercel.com/dashboard` + registrador de domínio | Vercel (`sagas`) | `[DEPLOY]` / `[VENDER]` | 10 min | `[ ]` |
| **05** | Confirmar chave PIX estática real, titular, banco receptor e CNPJ do rodapé | App do banco PJ + `https://vercel.com/dashboard` | Vercel (`sagas`: `VITE_PIX_KEY`) + confirmar ao agente titular/banco/CNPJ | `[VENDER]` | 5 min | `[ ]` |
| **06** | Confirmar WhatsApp oficial (`556791188356` — verificar 9º dígito) | WhatsApp Business do dono | Confirmar ao agente p/ atualizar 7 componentes da loja (se necessário) | `[VENDER]` | 2 min | `[ ]` |
| **07** | Autorizar domínio `sagas.moda` no Firebase Console + configurar `FIREBASE_PROJECT_ID` (se usar Login Google) | `https://console.firebase.google.com` | Firebase Auth + Render (`FIREBASE_PROJECT_ID`) | `[VENDER]` | 5 min | `[ ]` |
| **08** | Enviar catálogo real (fotos, preços, CMV, grade/estoque, NCM) + decidir sobre produto teste `SAG-PROD-611` (`"to+"`) | Planilha / pasta de fotos do dono + `https://erp.sagas.moda` | Enviar planilha/fotos ao agente (ou cadastrar no ERP) | `[VENDER]` / `[NF-e PROD]` | 30–60 min | `[ ]` |
| **09** | Gerar `NFE_PFX_BASE64` do Certificado A1 (válido até 28/10/2027) + rotação opcional de senha *(cadeia ICP-Brasil já OK)* | Terminal local fora do Git -> `https://dashboard.render.com` | Render (`NFE_PFX_BASE64`, `NFE_PASSWORD`) | `[NF-e PROD]` | 10 min | `[ ]` |
| **10** | Criar Service Account Google Cloud + pasta `SAGAS-NFE-5ANOS` no Google Drive + validar `npm run drive:test` | `https://console.cloud.google.com` + `https://drive.google.com` | Render + `.env.local` (`GOOGLE_SERVICE_ACCOUNT_JSON`, `DRIVE_FOLDER_ID`) | `[NF-e PROD]` | 15 min | `[ ]` |
| **11** | Validação contábil (CRT/CFOP/CSOSN/NCM) + Credenciamento SEFAZ-SP Produção + `NFE_INITIAL_NUMBER`/`NFE_SERIE` + autorizar virada | `https://www.fazenda.sp.gov.br/nfe/` + contador | Render (`NFE_ENV=production`, `NFE_ALLOW_PRODUCTION=true`, `NFE_INITIAL_NUMBER`) | `[NF-e PROD]` | 1–3 dias úteis | `[ ]` |
| **12** | Configurar Mercado Pago (PIX dinâmico / cartão com baixa automática via webhook) | `https://www.mercadopago.com.br/developers/panel` | Render (`PIX_MODE`, `MERCADOPAGO_ACCESS_TOKEN`, `MERCADOPAGO_WEBHOOK_SECRET`) | `[OPCIONAL]` | 15 min | `[ ]` |
| **13** | Configurar Google Search Console + GA4 (`sagas.moda`) | `https://search.google.com/search-console` + `https://analytics.google.com` | Confirmar IDs ao agente (`index.html`) | `[OPCIONAL]` | 10 min | `[ ]` |

---

## Detalhamento Passo a Passo por Item

### Item 01 — Confirmar URL real do Neon + gerar `JWT_SECRET` e `PII_ENCRYPTION_KEY`

1. **Passo a passo exato com URL do console:**
   - Acesse `https://console.neon.tech` → abra o projeto PostgreSQL da SAGAS → aba **Connection Details**.
   - Copie a string **Pooled connection** (`DATABASE_URL`) e a string **Direct connection** (`DATABASE_URL_UNPOOLED`).
   - *Atenção da auditoria:* localmente `.env`/`.env.local` e `.env.production` possuem `DATABASE_URL` de comprimentos diferentes; confirme no console Neon qual é a branch `production` real.
   - No terminal local, gere 2 (ou 3) chaves criptográficas aleatórias de 64 caracteres hex (256 bits) para `JWT_SECRET`, `PII_ENCRYPTION_KEY` e opcionalmente `OAUTH_STATE_SECRET`:
     ```bash
     node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
     ```
2. **Por que o agente não pode fazer:** exige acesso à conta privada do dono no Neon Console e geração/guarda exclusiva de segredos mestres de produção.
3. **O que colar de volta e onde:** colar `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `JWT_SECRET` (>= 32 chars) e `PII_ENCRYPTION_KEY` diretamente em **Render Dashboard → Service `erpsagas` → Environment**. *(Sem `JWT_SECRET`, `ERP_INTERNAL_API_KEY` e `PII_ENCRYPTION_KEY`, o servidor recusa iniciar em `NODE_ENV=production`.)*
4. **Tempo estimado:** 5 min.
5. **Bloqueia:** `[DEPLOY]`.
6. **Ordem de dependência:** nenhum pré-requisito; **pré-requisito obrigatório para o Item 02**.

---

### Item 02 — Configurar Web Service e Envs no Render (`erpsagas.onrender.com`)

1. **Passo a passo exato com URL do console:**
   - Acesse `https://dashboard.render.com` → abra (ou crie) o Web Service **`erpsagas`** conectado ao repositório `erpSagas` (branch `main`).
   - Em **Settings**, verifique:
     - **Health Check Path:** `/api/health`
     - **Runtime:** Node (`npm install && npx prisma generate && npm run build`, Start Command `npm start`) **ou** Docker (`Dockerfile`).
     - **Alerta crítico do `Dockerfile`:** o `Dockerfile` atual (estágio `runner`, linhas 35–42) ainda **não copia `/app/certs`** (`certs/icp-brasil-chain.pem`). Se escolher runtime **Docker**, peça ao agente para corrigir o `Dockerfile` antes do go-live de NF-e (Item 11) — em runtime Node nativo, `certs/` já está no workspace.
     - **Plano Free vs Starter (Cold Start):** no Free Tier do Render, o servidor hiberna após ~15 min sem tráfego, causando demora de **30–60s no primeiro acesso** (risco de timeout no checkout), perda da fila em memória de retry do `backupDrive.ts` e reset do rate-limiter. Para produção com clientes reais, recomenda-se **Starter ($7/mês)**; enquanto testar no Free, configure um monitor externo (ex: UptimeRobot) pingando `GET https://erpsagas.onrender.com/api/health` a cada 10–14 min.
   - Em **Environment → Environment Variables**, configure todas as variáveis listadas em `docs/RENDER_ENV.md` (mantendo **`NFE_ENV=homologation`** e **`NFE_ALLOW_PRODUCTION=false`** nesta etapa).
   - Após o deploy concluir, abra `https://erpsagas.onrender.com/api/health` e confirme `{ "status": "ok", "db": "ok", "nfeEnv": "homologation", "pixMode": "static" }`.
2. **Por que o agente não pode fazer:** requer login na conta Render do dono, gestão de faturamento (Free vs Starter) e inserção de secrets no painel.
3. **O que colar de volta e onde:** preencher as envs em **Render Dashboard → Environment**; opcionalmente confirmar ao agente que `/api/health` retornou `db: "ok"`.
4. **Tempo estimado:** 15 min.
5. **Bloqueia:** `[DEPLOY]`.
6. **Ordem de dependência:** depende do **Item 01** (Neon + chaves). Pré-requisito para **Itens 03, 04, 09, 10, 11**.

---

### Item 03 — Configurar Vercel do ERP Admin (`erp.sagas.moda`)

1. **Passo a passo exato com URL do console:**
   - Acesse `https://vercel.com/dashboard` → abra o projeto do ERP Admin (`erp-sagas`, repo `erpSagas`).
   - Em **Settings → Domains**, confirme `erp.sagas.moda` (e/ou `erp-sagas.vercel.app`) com SSL ativo.
   - Em **Settings → Environment Variables**:
     - Opcional: `VITE_API_URL=https://erpsagas.onrender.com` (se omitida, `vercel.json` já faz rewrite de `/api/*` para `https://erpsagas.onrender.com/api/*` e `src/services/apiClient.ts` faz fallback para a mesma URL).
     - **PROIBIDO / ALERTA DE SEGURANÇA:** **NÃO** defina `VITE_ERP_API_KEY` na Vercel. Toda variável `VITE_*` é embutida no JavaScript público do navegador. O painel ERP já autentica operadores com JWT (`sagas_admin_token`).
2. **Por que o agente não pode fazer:** requer acesso à conta Vercel e gestão de domínio do dono.
3. **O que colar de volta e onde:** configurar diretamente em **Vercel → `erp-sagas` → Settings**; confirmar que o login admin em `https://erp.sagas.moda` funciona.
4. **Tempo estimado:** 5 min.
5. **Bloqueia:** `[DEPLOY]`.
6. **Ordem de dependência:** depende do **Item 02** (API Render no ar).

---

### Item 04 — Configurar Vercel da Loja (`sagas.moda`) + DNS + Envs Seguras

1. **Passo a passo exato com URL do console:**
   - Acesse `https://vercel.com/dashboard` → abra o projeto da loja (`sagas`).
   - Em **Settings → Domains**, confirme `sagas.moda` e `www.sagas.moda` apontados no seu registrador de domínio (DNS A/CNAME da Vercel com HTTPS ativo).
   - Em **Settings → Environment Variables**, configure:
     - `VITE_BACKEND_URL=https://erpsagas.onrender.com`
     - `VITE_PIX_KEY=<CHAVE_PIX_REAL_DO_ITEM_05>` *(crítico: sem `VITE_PIX_KEY`, clientes novos veem QR Code estático vazio até a chave ser definida)*
   - **PROIBIDO / ALERTA DE SEGURANÇA:** **NÃO** configure `MERCADOPAGO_ACCESS_TOKEN` nem `VITE_ERP_API_KEY` na Vercel da loja (a auditoria detectou `MERCADOPAGO_ACCESS_TOKEN` preenchido em `.env.production` local de `sagas` — tokens secretos pertencem **exclusivamente** ao backend no Render).
   - Faça redeploy da loja na Vercel após salvar as envs.
2. **Por que o agente não pode fazer:** requer acesso ao painel Vercel e ao registrador de DNS do domínio `sagas.moda`.
3. **O que colar de volta e onde:** colar `VITE_BACKEND_URL` e `VITE_PIX_KEY` em **Vercel → projeto `sagas` → Environment Variables**.
4. **Tempo estimado:** 10 min.
5. **Bloqueia:** `[DEPLOY]` / `[VENDER]`.
6. **Ordem de dependência:** depende dos **Itens 02 e 05**.

---

### Item 05 — Confirmar PIX Estático Real (Chave, Titular, Banco e CNPJ)

1. **Passo a passo exato com URL do console:**
   - Abra o aplicativo do banco PJ da SAGAS (onde os pagamentos PIX cairão).
   - Confirme qual chave PIX oficial será usada na loja (recomendado: **CNPJ** ou **chave aleatória** da conta PJ) e anote exatamente:
     - Chave PIX (`VITE_PIX_KEY`)
     - Tipo da chave (`cnpj` / `cpf` / `email` / `telefone` / `aleatoria`)
     - Nome do recebedor (`merchantName`, até 25 chars sem acento, ex: `SAGAS MODA`)
     - Cidade do recebedor (`merchantCity`, ex: `SAO PAULO`)
     - Banco exibido ao cliente (`bankName`, hoje o default é `Mercado Pago (MEI)`)
   - Confirme também se o CNPJ exibido no rodapé da loja (`src/components/Footer.tsx:171` — `69.249.479/0001-09 • São Paulo - SP`) é o CNPJ MEI oficial.
   - **Fluxo operacional:** em `PIX_MODE="static"`, cada pagamento exige conferência do comprovante recebido no WhatsApp + conferência do extrato no app do banco antes de clicar em **"Confirmar pagamento PIX"** no ERP (`LogisticsHub`).
2. **Por que o agente não pode fazer:** apenas o dono tem acesso à conta bancária PJ e responsabilidade financeira sobre qual conta recebe as vendas.
3. **O que colar de volta e onde:** colocar `VITE_PIX_KEY` na **Vercel (`sagas`)** (Item 04) e informar ao agente `pixKeyType`, `merchantName`, `merchantCity`, `bankName` e confirmação do CNPJ caso precisem ser ajustados nos defaults da loja.
4. **Tempo estimado:** 5 min.
5. **Bloqueia:** `[VENDER]`.
6. **Ordem de dependência:** nenhum pré-requisito; **pré-requisito para o Item 04**.

---

### Item 06 — Confirmar WhatsApp Oficial da Loja (`556791188356`)

1. **Passo a passo exato com URL do console:**
   - A auditoria identificou o número **`556791188356`** / **`(67) 9118-8356`** hardcoded em 7 componentes da loja (`PaymentCheckoutScreen`, `CheckoutModal`, `OrdersScreen`, `Footer`, `Header`, `LoginScreen`, `ProfileScreen`).
   - Teste o link `https://wa.me/556791188356` no seu celular e confirme se abre corretamente o WhatsApp oficial de atendimento/comprovantes da SAGAS (ou se deve conter o 9º dígito, ex: `5567991188356`, ou outro número).
2. **Por que o agente não pode fazer:** somente o dono sabe qual número ativo de WhatsApp Business receberá os comprovantes PIX dos clientes.
3. **O que colar de volta e onde:** responder ao agente confirmando `"OK manter 556791188356"` ou informando o número completo com DDI+DDD para atualização nos 7 arquivos.
4. **Tempo estimado:** 2 min.
5. **Bloqueia:** `[VENDER]`.
6. **Ordem de dependência:** independente (pode ser feito em paralelo com o Item 05).

---

### Item 07 — Autorizar Domínio `sagas.moda` no Firebase Console (Login Google)

1. **Passo a passo exato com URL do console:**
   - *Observação:* login e-mail/senha da loja funciona diretamente via JWT + Neon sem Firebase. Este item é obrigatório **se** você quiser o botão **Entrar com Google** ativo na loja.
   - Acesse `https://console.firebase.google.com` → abra o projeto configurado em `sagas/firebase-applet-config.json`.
   - Vá em **Authentication → Settings → Authorized domains** → clique em **Add domain** e adicione `sagas.moda` e `www.sagas.moda` (sem isso, `signInWithPopup` falha com `auth/unauthorized-domain`).
   - Copie o **Project ID** em **Project Settings → General**.
2. **Por que o agente não pode fazer:** exige acesso à conta Google/Firebase Console do dono.
3. **O que colar de volta e onde:** colar `FIREBASE_PROJECT_ID=<project-id>` em **Render Dashboard → Service `erpsagas` → Environment** (lido em `server/routes/auth.ts:35`).
4. **Tempo estimado:** 5 min.
5. **Bloqueia:** `[VENDER]` *(somente para Login com Google; login tradicional não é bloqueado)*.
6. **Ordem de dependência:** depende do **Item 02** (Render) e **Item 04** (domínio `sagas.moda`).

---

### Item 08 — Enviar Catálogo Real & Revisar Produto Teste no Neon

1. **Passo a passo exato com URL do console:**
   - Acesse `https://erp.sagas.moda` (ou monte uma planilha/pasta para o agente importar em lote via `POST /api/products`) com os dados reais de cada peça:
     - **Obrigatórios para vender:** título, categoria (`Feminino`/`Infantil`/etc.), preço de venda (`> 0`), custo/CMV, fotos reais (capa + galeria), grade (`cor` × `tamanho`) com estoque físico real por variação e descrição.
     - **Obrigatório para NF-e:** **NCM de 8 dígitos** por peça (validado com o contador — ver tabela de referência em `docs/NFE.md`). Sem NCM real, o ERP grava fallback genérico `61044200`.
     - **Opcionais com fallback automático:** origem ICMS (`0` Nacional por padrão; informar `1`/`2` apenas se importado), GTIN/EAN-13 (se tiver código GS1 real; sem GS1 a NF-e envia `"SEM GTIN"` automaticamente), peso/dimensões reais (padrão `250g`, `4×20×25cm`).
   - **Atenção ao banco Neon atual:** existe 1 produto ativo (`SAG-PROD-611`, título `"to+"`, NCM `61044200`, 3 variações P/M/G). Revise ou inative no painel ERP se for item de teste antes de divulgar a loja.
2. **Por que o agente não pode fazer:** fotos reais, preços, custos, estoque físico e classificação comercial/fiscal pertencem exclusivamente ao estoque real do dono.
3. **O que colar de volta e onde:** enviar planilha + links/arquivos de fotos ao agente para cadastro automatizado no Neon, ou cadastrar diretamente em `https://erp.sagas.moda`.
4. **Tempo estimado:** 30–60 min.
5. **Bloqueia:** `[VENDER]` / `[NF-e PROD]`.
6. **Ordem de dependência:** depende dos **Itens 02 e 03** (ERP no ar).

---

### Item 09 — Gerar `NFE_PFX_BASE64` do Certificado A1 (+ Rotação Opcional de Senha)

1. **Passo a passo exato com URL do console:**
   - *Status auditado:*
     - `certs/icp-brasil-chain.pem` **JÁ está instalado e validado** no repositório (186 CAs oficiais do ITI, validado via OpenSSL contra `nfe.fazenda.sp.gov.br:443`; vencimento mais próximo em **28/07/2027**). **Nenhuma ação necessária na cadeia agora.**
     - O `.pfx` local configurado em `.env.local` é válido até **28/10/2027** (emissor `AC SOLUTI RFB V5`, ~326 dias restantes).
   - **Opcional (recomendado se a senha atual já circulou em chat/e-mail):** re-empacote o `.pfx` localmente fora do Git com uma nova senha antes de gerar o Base64:
     ```bash
     openssl pkcs12 -in "C:/certs-privados/atual.pfx" -nodes -out "C:/certs-privados/tmp.pem"
     openssl pkcs12 -export -in "C:/certs-privados/tmp.pem" -out "C:/certs-privados/sagas-a1-novo.pfx"
     # Apague tmp.pem imediatamente após gerar o novo .pfx!
     ```
   - **Gerar `NFE_PFX_BASE64` sem gravar no Git e sem imprimir no terminal:**
     - **Windows (PowerShell):**
       ```powershell
       [Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\caminho\fora-do-repo\certificado-a1.pfx")) | Set-Clipboard
       ```
     - **Linux (Bash + xclip) / macOS (Bash + pbcopy):**
       ```bash
       # Linux:
       base64 -w 0 ~/certs-privados/certificado-a1.pfx | xclip -selection clipboard
       # macOS:
       base64 -i ~/certs-privados/certificado-a1.pfx | tr -d '\n' | pbcopy
       ```
   - Abra `https://dashboard.render.com` → `erpsagas` → **Environment** → adicione `NFE_PFX_BASE64` (cole da área de transferência) e `NFE_PASSWORD`.
   - Limpe a área de transferência após salvar (`Set-Clipboard ""` no PowerShell).
2. **Por que o agente não pode fazer:** certificado digital e-CNPJ A1 + senha são credenciais jurídicas privadas e nunca devem transitar em commits ou prompts/logs.
3. **O que colar de volta e onde:** colar `NFE_PFX_BASE64` e `NFE_PASSWORD` diretamente em **Render Dashboard → Environment** (e atualizar `NFE_PFX_PATH`/`NFE_PASSWORD` em `.env.local` se rotacionou a senha).
4. **Tempo estimado:** 10 min.
5. **Bloqueia:** `[NF-e PROD]`.
6. **Ordem de dependência:** depende do **Item 02** (Render).

---

### Item 10 — Google Cloud Service Account + Pasta Google Drive (`SAGAS-NFE-5ANOS`)

1. **Passo a passo exato com URL do console:**
   - Crie/selecione um projeto em `https://console.cloud.google.com/projectcreate` (ex: `sagas-nfe-backup`).
   - Ative a **Google Drive API** em `https://console.cloud.google.com/apis/library/drive.googleapis.com` → clique em **Ativar**.
   - Crie uma **Service Account** em `https://console.cloud.google.com/iam-admin/serviceaccounts/create` (ex: `sagas-nfe-drive`; não precisa conceder papel IAM no projeto).
   - Abra a Service Account criada → aba **Chaves (Keys)** → **Adicionar chave** → **Criar nova chave** → **JSON** → salve **fora do Git** (ex: `C:\certs-privados\sagas-drive-sa.json`).
   - Acesse `https://drive.google.com/` → crie a pasta **`SAGAS-NFE-5ANOS`**.
   - Abra a pasta e copie o **`DRIVE_FOLDER_ID`** na barra de endereço (`.../folders/<DRIVE_FOLDER_ID>`).
   - Clique em **Compartilhar** na pasta → adicione o `client_email` do JSON como **Editor** (desmarque notificação por e-mail).
   - Compacte o JSON em 1 linha para o Render (PowerShell):
     ```powershell
     (Get-Content "C:\certs-privados\sagas-drive-sa.json" -Raw | ConvertFrom-Json | ConvertTo-Json -Compress) | Set-Clipboard
     ```
   - Valide localmente após preencher `.env.local`:
     ```bash
     npm run drive:test
     ```
     *(O script envia `TESTE-drive-check-*.txt`, confirma o `fileId` e apaga o arquivo em seguida.)*
2. **Por que o agente não pode fazer:** exige conta Google Cloud / Google Drive do dono para criação da Service Account e propriedade jurídica dos XMLs por 5 anos.
3. **O que colar de volta e onde:**
   - **Render Dashboard → Environment:** `GOOGLE_SERVICE_ACCOUNT_JSON` (JSON em 1 linha) e `DRIVE_FOLDER_ID`.
   - **`.env.local` (fora do Git):** `GOOGLE_SERVICE_ACCOUNT_JSON="C:/certs-privados/sagas-drive-sa.json"` e `DRIVE_FOLDER_ID="<id>"` para rodar `npm run drive:test`.
4. **Tempo estimado:** 15 min.
5. **Bloqueia:** `[NF-e PROD]`.
6. **Ordem de dependência:** depende do **Item 02** (Render).

---

### Item 11 — Validação Contábil + Credenciamento SEFAZ-SP Produção + Virada Controlada

1. **Passo a passo exato com URL do console:**
   - **Contador:** confirme formalmente os parâmetros fiscais para a empresa:
     - **CRT:** `4` (MEI — NT 2024.001) ou `1` (Simples Nacional)
     - **CFOP:** `5102` (operação interna SP) / `6102` (interestadual) — já calculado automaticamente
     - **CSOSN:** `102` (padrão) ou `103`
     - **NCM** de todos os produtos cadastrados no Item 08 (ver referência em `docs/NFE.md`).
   - **Credenciamento SEFAZ-SP Produção:** acesse `https://www.fazenda.sp.gov.br/nfe/` (Posto Fiscal Eletrônico / CADESP) com o certificado A1 e confirme que o CNPJ + IE estão credenciados para **emissão de NF-e modelo 55 em Produção** *(estar habilitado em homologação não libera produção automaticamente)*.
   - **Sequência numérica (`NFE_INITIAL_NUMBER` / `NFE_SERIE`):** se o CNPJ já emitiu NF-e anteriormente na série `1` em outro emissor, configure `NFE_INITIAL_NUMBER` com o próximo número livre **ou** use `NFE_SERIE="2"` para evitar rejeição SEFAZ `204` / `539` (duplicidade de NF-e).
   - **Virada controlada (somente após Itens 08, 09, 10 e validações acima OK):**
     - No Render (`https://dashboard.render.com`), altere `NFE_ENV="production"` e `NFE_ALLOW_PRODUCTION="true"` (e `NFE_INITIAL_NUMBER`/`NFE_SERIE` se aplicável).
     - Emita **1 NF-e piloto de valor baixo** (ex: R$ 1,00–R$ 5,00), valide a chave de 44 dígitos no Portal Nacional da NF-e (`https://www.nfe.fazenda.gov.br`), confira o DANFE sem tarja de homologação, confirme o XML + PDF na pasta `SAGAS-NFE-5ANOS` no Google Drive e cancele a nota piloto em até 24h (prazo legal SP) se aplicável.
2. **Por que o agente não pode fazer:** envolve responsabilidade tributária do contador, credenciamento governamental na SEFAZ-SP com e-CNPJ e autorização legal para emissão de documento fiscal com valor jurídico.
3. **O que colar de volta e onde:** configurar `NFE_CRT`, `NFE_CSOSN`, `NFE_SERIE`, `NFE_INITIAL_NUMBER`, `NFE_ENV="production"` e `NFE_ALLOW_PRODUCTION="true"` em **Render Dashboard → Environment**; confirmar ao agente caso precise ajustar NCMs no catálogo.
4. **Tempo estimado:** 1–3 dias úteis (depende do retorno do contador e liberação SEFAZ-SP).
5. **Bloqueia:** `[NF-e PROD]`.
6. **Ordem de dependência:** depende dos **Itens 02, 08, 09 e 10** *(+ correção do `Dockerfile` `/app/certs` se Render usar Docker)*.

---

### Item 12 — Mercado Pago (PIX Dinâmico / Cartão Automático) `[OPCIONAL]`

1. **Passo a passo exato com URL do console:**
   - *Observação:* **não é necessário** para iniciar as vendas com PIX estático + confirmação manual no ERP.
   - Quando quiser ativar checkout cartão ou PIX dinâmico com baixa automática, acesse `https://www.mercadopago.com.br/developers/panel` → **Suas integrações** → selecione sua aplicação → **Credenciais de produção** (`Access Token`).
   - Em **Webhooks → Configurar notificações**, cadastre `https://erpsagas.onrender.com/api/payment/webhook` para eventos `payment` e copie a **Assinatura secreta** (`MERCADOPAGO_WEBHOOK_SECRET`).
2. **Por que o agente não pode fazer:** exige autenticação na conta financeira do dono no Mercado Pago e geração de credenciais de produção.
3. **O que colar de volta e onde:** colar `MERCADOPAGO_ACCESS_TOKEN`, `MERCADOPAGO_WEBHOOK_SECRET` e ajustar `PIX_MODE="mercadopago"` (ou `"hybrid"`) **somente no Render Dashboard → Environment** (nunca na Vercel).
4. **Tempo estimado:** 15 min.
5. **Bloqueia:** `[OPCIONAL]`.
6. **Ordem de dependência:** depende do **Item 02** (Render no ar).

---

### Item 13 — Google Search Console & Google Analytics 4 (`sagas.moda`) `[OPCIONAL]`

1. **Passo a passo exato com URL do console:**
   - Acesse `https://search.google.com/search-console` → adicione a propriedade `https://sagas.moda` → valide via DNS ou meta tag `google-site-verification` → envie os sitemaps já prontos em `https://sagas.moda/sitemap.xml`.
   - Opcional: acesse `https://analytics.google.com` → crie propriedade GA4 para `sagas.moda` e copie o Measurement ID (`G-XXXXXXXXXX`).
2. **Por que o agente não pode fazer:** exige conta Google do dono para propriedade de SEO/analytics.
3. **O que colar de volta e onde:** enviar o código de verificação (`google-site-verification`) e/ou Measurement ID (`G-...`) ao agente para inclusão em `sagas/index.html`.
4. **Tempo estimado:** 10 min.
5. **Bloqueia:** `[OPCIONAL]`.
6. **Ordem de dependência:** depende do **Item 04** (domínio `sagas.moda` publicado).
