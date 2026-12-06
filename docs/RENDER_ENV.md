# Variáveis de Ambiente — Deploy de Produção no Render (`erpSagas`)

Este documento lista **todas as variáveis de ambiente exatas** necessárias para rodar a API do **SAGAS.MODA ERP** no Render (`https://erpsagas.onrender.com`) com segurança, sem jamais expor segredos, senhas ou arquivos `.pfx` no repositório Git.

> [!CAUTION]
> **NUNCA** commite `.env`, `.env.local`, `.env.production`, arquivos `.pfx`/`.p12`, senhas de certificado, chaves JWT ou credenciais JSON do Google no Git. Configure todos os valores reais exclusivamente em **Render Dashboard → Service → Environment → Environment Variables**.

> [!IMPORTANT]
> **Gate de Produção NF-e:** Mantenha **`NFE_ENV="homologation"`** e **`NFE_ALLOW_PRODUCTION="false"`** no primeiro deploy no Render até concluir integralmente o checklist de go-live em `docs/NFE.md` (validação contábil, cadeia ICP-Brasil, teste de backup no Drive e autorização explícita do dono do produto).

---

## 1. Runtime, Rede e CORS

| Variável | Obrigatória | Exemplo / Placeholder Seguro | Descrição |
| :--- | :---: | :--- | :--- |
| `NODE_ENV` | Sim | `production` | Ativa headers HSTS, validações estritas de segurança (`JWT_SECRET`, `ERP_INTERNAL_API_KEY`, `PII_ENCRYPTION_KEY`) e desabilita origens `localhost` no CORS. |
| `PORT` | Auto (Render) | `3001` | Porta HTTP do servidor Express (o Render injeta automaticamente; default interno `3001`). |
| `CORS_ORIGINS` | Recomendada | `https://sagas.moda,https://www.sagas.moda,https://erp.sagas.moda,https://erpsagas.onrender.com,https://erp-sagas.vercel.app` | Lista separada por vírgula de origens extras autorizadas no CORS (somadas às origens oficiais já embutidas em `server/index.ts`). |
| `APP_PUBLIC_URL` | Sim | `https://sagas.moda` | URL pública da loja (usada em callbacks e `back_urls` de pagamento). |
| `API_PUBLIC_URL` | Sim | `https://erpsagas.onrender.com` | URL pública da API ERP no Render (usada como `notification_url` de webhooks). |
| `PUBLIC_API_URL` | Opcional | `https://erpsagas.onrender.com` | Alias de URL pública da API para integrações de marketplace/OAuth. |
| `ERP_FRONTEND_URL` | Recomendada | `https://erp.sagas.moda` | URL do painel administrativo ERP (usada em redirecionamentos pós-OAuth). |

---

## 2. Banco de Dados — Neon PostgreSQL

| Variável | Obrigatória | Exemplo / Placeholder Seguro | Descrição |
| :--- | :---: | :--- | :--- |
| `DATABASE_URL` | Sim | `postgresql://USER:PASSWORD@ep-xxxx-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require` | String de conexão **pooled** do Neon (usada pelo Prisma Client em runtime). |
| `DATABASE_URL_UNPOOLED` | Sim | `postgresql://USER:PASSWORD@ep-xxxx.us-east-1.aws.neon.tech/neondb?sslmode=require` | String de conexão **direta** (`directUrl` em `prisma/schema.prisma`) usada em `prisma migrate deploy` e backups. |

---

## 3. Segurança, Autenticação e Criptografia

| Variável | Obrigatória | Exemplo / Placeholder Seguro | Descrição |
| :--- | :---: | :--- | :--- |
| `JWT_SECRET` | Sim | `<GERAR_HEX_64_CHARS_ALEATORIOS>` | Segredo HS256 para JWT admin/cliente (**mínimo 32 caracteres** exigido em `NODE_ENV=production`). |
| `ERP_INTERNAL_API_KEY` | Sim | `<GERAR_HEX_64_CHARS_ALEATORIOS>` | Chave interna de autenticação M2M / acesso administrativo (obrigatória em `NODE_ENV=production`, senão o servidor recusa iniciar). |
| `PII_ENCRYPTION_KEY` | Sim | `<GERAR_HEX_64_CHARS_32_BYTES>` | Chave AES-256 para criptografia de dados pessoais sensíveis (CPF/CNPJ/telefone) no banco (obrigatória em `NODE_ENV=production`). |
| `OAUTH_STATE_SECRET` | Recomendada | `<GERAR_HEX_64_CHARS_ALEATORIOS>` | Segredo para assinar parâmetro `state` de fluxos OAuth de integrações (fallback para `JWT_SECRET` se omitido). |
| `FIREBASE_PROJECT_ID` | Opcional* | `sagas-moda-prod` | ID do projeto Firebase (*obrigatório em `server/routes/auth.ts` **apenas** se a loja usar Login com Google via Firebase Auth; também adicionar `sagas.moda` em *Authorized domains* no Firebase Console). |
| `ADMIN_PASSWORD` | Seed apenas | `<SENHA_FORTE_MIN_12_CHARS>` | Senha inicial do administrador usada exclusivamente ao executar `npm run db:seed` (`prisma/seed.ts`, mínimo 12 caracteres). Não precisa ficar ativa após o seed inicial. |
| `AGENT_M2M_KEYS` | Opcional | `<CHAVE_AGENTE_1>,<CHAVE_AGENTE_2>` | Chaves M2M separadas por vírgula para rotas `/api/v2/agent/*` (deixar vazio se não houver agentes externos ativos). |

> **Como gerar chaves criptográficas seguras (64 chars hex / 256 bits) localmente:**
> ```bash
> node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
> ```

---

## 4. Pagamentos e PIX

| Variável | Obrigatória | Exemplo / Placeholder Seguro | Descrição |
| :--- | :---: | :--- | :--- |
| `PIX_MODE` | Recomendada | `static` | Modo PIX ativo reportado em `GET /api/health`. Valores suportados: `static` (PIX estático com confirmação manual no ERP), `mercadopago` (PIX dinâmico com webhook) ou `hybrid`. Se omitida, infere `mercadopago` quando `MERCADOPAGO_ACCESS_TOKEN` está preenchido ou `static` caso contrário. |
| `MERCADOPAGO_ACCESS_TOKEN` | Opcional* | `APP_USR-0000000000000000-000000-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx-000000000` | Token de produção do Mercado Pago (*obrigatório apenas se `PIX_MODE=mercadopago` ou checkout cartão/preferência via MP estiver ativo). |
| `MERCADOPAGO_WEBHOOK_SECRET` | Opcional* | `<CHAVE_ASSINATURA_WEBHOOK_MERCADOPAGO>` | Segredo HMAC-SHA256 configurado no painel do Mercado Pago para validar `x-signature` em `POST /api/payment/webhook` (*obrigatório se usar webhook MP). |

> **Nota sobre Chave PIX Estática:** Em modo `PIX_MODE="static"`, a chave PIX exibida ao cliente na loja `sagas.moda` é configurada nas configurações da loja/checkout estático, e a baixa do pedido ocorre após conferência do comprovante pelo administrador no ERP.

---

## 5. NF-e / SEFAZ (Emitente MEI — `CRT=4`)

| Variável | Obrigatória | Exemplo / Placeholder Seguro | Descrição |
| :--- | :---: | :--- | :--- |
| `NFE_ENV` | Sim | `homologation` | Ambiente fiscal: manter **`homologation`** no deploy inicial. Só mudar para `production` após conclusão do checklist em `docs/NFE.md` e aprovação formal. |
| `NFE_ALLOW_PRODUCTION` | Sim | `false` | Trava de segurança em runtime. Deve permanecer **`false`** em homologação; somente definir `true` junto com `NFE_ENV=production` no momento do go-live autorizado. |
| `NFE_PFX_BASE64` | Sim (Render) | `<BASE64_UMA_LINHA_DO_CERTIFICADO_A1_PFX>` | Conteúdo binário do certificado digital e-CNPJ A1 (`.pfx`) codificado em Base64. Em runtime, `server/services/nfe/config.ts` decodifica para `os.tmpdir()` com permissão restrita `0o600`, reaproveita pelo hash SHA-256 e limpa com sobrescrita ao encerrar o processo. **Nunca é logado.** |
| `NFE_PFX_PATH` | Fallback local | `C:/caminho/seguro/fora-do-repo/certificado-a1.pfx` | Usado **apenas** como fallback quando `NFE_PFX_BASE64` não estiver definido (ex: desenvolvimento local ou Secret File montado em `/etc/secrets/certificado-a1.pfx`). |
| `NFE_PASSWORD` | Sim | `<SENHA_DO_CERTIFICADO_A1>` | Senha do certificado digital A1 (`.pfx`). **Nunca é logada.** |
| `NFE_ICP_CA_PATH` | Sim (Prod) | `certs/icp-brasil-chain.pem` | Caminho da cadeia pública de CAs ICP-Brasil em PEM (obrigatória em `NFE_ENV=production` para validação TLS estrita `rejectUnauthorized: true`). |
| `NFE_CNPJ` | Sim | `00000000000000` | CNPJ do emitente (14 dígitos numéricos, sem máscara). |
| `NFE_IE` | Sim | `000000000000` | Inscrição Estadual do emitente (ou `ISENTO` se aplicável). |
| `NFE_RAZAO_SOCIAL` | Sim | `RAZAO SOCIAL COMPLETA MEI` | Razão social oficial cadastrada na Receita Federal / SEFAZ. |
| `NFE_FANTASIA` | Recomendada | `SAGAS MODA` | Nome fantasia exibido no DANFE e etiqueta 100×150. |
| `NFE_ENDERECO_LOGRADOURO` | Sim | `Rua Exemplo` | Logradouro do endereço fiscal do emitente. |
| `NFE_ENDERECO_NUMERO` | Sim | `100` | Número do endereço fiscal (ou `S/N`). |
| `NFE_ENDERECO_COMPLEMENTO` | Opcional | `Sala 1` | Complemento do endereço fiscal (pode ficar vazio). |
| `NFE_ENDERECO_BAIRRO` | Sim | `Centro` | Bairro do endereço fiscal. |
| `NFE_ENDERECO_CIDADE` | Sim | `Sao Paulo` | Município do endereço fiscal. |
| `NFE_ENDERECO_CMUN` | Sim | `3550308` | Código IBGE de 7 dígitos do município (ex: `3550308` = São Paulo/SP). |
| `NFE_ENDERECO_UF` | Sim | `SP` | Sigla da UF do emitente (2 letras). |
| `NFE_ENDERECO_CEP` | Sim | `01001000` | CEP do emitente (8 dígitos numéricos). |
| `NFE_ENDERECO_FONE` | Recomendada | `11999999999` | Telefone comercial do emitente (somente dígitos). |
| `NFE_NCM_PADRAO` | Sim | `61091000` | NCM padrão de 8 dígitos para itens sem NCM específico cadastrado. |
| `NFE_CSOSN` | Sim | `102` | CSOSN padrão (`102` ou `103`). |
| `NFE_CRT` | Sim | `4` | Código de Regime Tributário: **`4`** = MEI (NT 2024.001) ou `1` = Simples Nacional. |
| `NFE_SERIE` | Sim | `1` | Série da NF-e (1 a 3 dígitos; padrão `1`). Se o CNPJ já emitiu NF-e na série `1` em outro sistema, avalie usar série `2` ou definir `NFE_INITIAL_NUMBER`. |
| `NFE_INITIAL_NUMBER` | Opcional* | `1` | Número inicial da sequência de NF-e caso ainda não haja notas emitidas no banco (*obrigatório ajustar se o CNPJ já emitiu NF-e na mesma série fora do ERP, para evitar rejeição SEFAZ `204`/`539`). |
| `NFE_OUTPUT_DIR` | Opcional | `/tmp/sagas-nfe` | Diretório temporário para artefatos transitórios de geração de DANFE (default `tmp/nfe-teste`). |

---

## 6. Backup Fiscal de 5 Anos — Google Drive

| Variável | Obrigatória | Exemplo / Placeholder Seguro | Descrição |
| :--- | :---: | :--- | :--- |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Sim (Prod) | `{"type":"service_account","project_id":"...","private_key":"-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n","client_email":"nfe-backup@projeto.iam.gserviceaccount.com","token_uri":"https://oauth2.googleapis.com/token"}` | Conteúdo JSON **em uma linha** da chave da Service Account do Google Cloud com acesso à Google Drive API (ou caminho de Secret File no Render). |
| `DRIVE_FOLDER_ID` | Sim (Prod) | `1AbCdEfGhIjKlMnOpQrStUvWxYz012345` | ID da pasta do Google Drive (ex: `SAGAS-NFE-BACKUP-5ANOS`) compartilhada como **Editor** com o `client_email` da Service Account. |

---

## 7. Como Gerar `NFE_PFX_BASE64` Sem Expor o `.pfx` no Git

1. **Mantenha o arquivo `.pfx` SEMPRE fora da pasta do repositório** (ex: `C:\certs-privados\certificado-a1.pfx` ou `~/certs-privados/certificado-a1.pfx`).
2. **NÃO salve o output Base64 em nenhum arquivo dentro de `erpSagas` ou `sagas`.** Copie diretamente para a área de transferência e cole no painel de Environment Variables do Render:

### No Windows (PowerShell)
```powershell
# Copia diretamente para a área de transferência sem imprimir no terminal e sem gravar arquivo em disco
[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\certs-privados\certificado-a1.pfx")) | Set-Clipboard
Write-Host "Base64 copiado para a area de transferencia. Cole em NFE_PFX_BASE64 no Render."
```

### No Linux / macOS (Bash)
```bash
# Linux (xclip):
base64 -w 0 ~/certs-privados/certificado-a1.pfx | xclip -selection clipboard

# macOS (pbcopy):
base64 -i ~/certs-privados/certificado-a1.pfx | tr -d '\n' | pbcopy
```

3. **No Render Dashboard:**
   - Abra o serviço `erpsagas` → **Environment** → **Add Environment Variable**.
   - Key: `NFE_PFX_BASE64` → cole o conteúdo da área de transferência (sem quebras de linha extras).
   - Key: `NFE_PASSWORD` → informe a senha do certificado A1.
   - Limpe a área de transferência após salvar (`Set-Clipboard ""` no PowerShell).
4. **Como o servidor trata `NFE_PFX_BASE64` em runtime:**
   - Ao carregar a configuração fiscal, `server/services/nfe/config.ts` decodifica o Base64 em um arquivo temporário exclusivo dentro de `os.tmpdir()` com permissão `0o600` (leitura/escrita apenas pelo usuário do processo `node`).
   - O arquivo é reaproveitado enquanto o hash SHA-256 não mudar e sobrescrito com zeros + removido no encerramento do processo.
   - Caso `NFE_PFX_BASE64` não esteja definido, o sistema faz fallback automático para `NFE_PFX_PATH`.

---

## 8. Verificação Pós-Deploy (`GET /api/health`)

Após o deploy no Render concluir, valide o endpoint de saúde:

```bash
curl -s https://erpsagas.onrender.com/api/health
```

Resposta esperada (campos originais preservados + diagnóstico aditivo):

```json
{
  "status": "ok",
  "service": "sagas.moda ERP Omnichannel API",
  "timestamp": "2026-12-06T00:00:00.000Z",
  "db": "ok",
  "nfeEnv": "homologation",
  "driveConfigured": true,
  "pixMode": "static"
}
```

- `db`: deve retornar `"ok"` (testado em tempo real com `SELECT 1` no Neon).
- `nfeEnv`: deve permanecer `"homologation"` até o go-live autorizado.
- `driveConfigured`: `true` quando `GOOGLE_SERVICE_ACCOUNT_JSON` e `DRIVE_FOLDER_ID` estão configurados.
- `pixMode`: `"static"`, `"mercadopago"` ou `"hybrid"`.

---

## 9. Observações Críticas de Hosting (Render Free Tier, Docker e Vercel)

> [!WARNING]
> **Cold Start no Free Tier do Render:** instâncias gratuitas hibernam após ~15 minutos sem tráfego e levam **30–60 segundos** para acordar no primeiro acesso. Além de risco de timeout no checkout da loja, a hibernação/reinício descarta a fila em memória de retry do `backupDrive.ts` e os contadores em memória do rate-limiter. Para vendas contínuas em produção, recomenda-se **Render Starter ($7/mês)** (ou ping externo em `GET /api/health` a cada 10–14 min durante testes no Free).

> [!CAUTION]
> **O que NUNCA colocar na Vercel (Frontend ERP e Loja):**
> - **NUNCA** defina `VITE_ERP_API_KEY` na Vercel do ERP Admin (`erp.sagas.moda`): qualquer variável `VITE_*` entra no bundle JavaScript público. O painel já autentica via JWT (`sagas_admin_token`).
> - **NUNCA** defina `MERCADOPAGO_ACCESS_TOKEN` (ou `JWT_SECRET`, `NFE_PFX_BASE64`, `NFE_PASSWORD`, `GOOGLE_SERVICE_ACCOUNT_JSON`) na Vercel da loja (`sagas.moda`). Tokens privados devem existir **apenas** no Render.

> [!NOTE]
> **Atenção se o deploy no Render usar `Dockerfile`:** verifique se o estágio `runner` do `Dockerfile` inclui `certs/` (`certs/icp-brasil-chain.pem`) antes de virar `NFE_ENV=production`. Em runtime Node nativo no Render (`npm start`), `certs/` já é incluído diretamente do repositório. Para o passo a passo completo do dono, consulte `docs/GO_LIVE_OWNER_CHECKLIST.md`.
