# Rich7 — site/PWA privado com simulador

Pacote publicável do **Rich7**: site instalável no iPhone (PWA) com o
simulador da **estratégia A** rodando no navegador, com ticks públicos da
Deriv. **Conta real desconectada**: sem login na Deriv, sem token, sem
ordens. Banner permanente: **SIMULADOR • CONTA REAL DESCONECTADA**.

O PWA mock anterior (`~/workspace/deriv-platform-pwa/`) foi preservado;
este pacote é a evolução com o simulador funcional dentro.

## O que tem

- `public/index.html` + `styles.css` — interface mobile-first em português:
  painel da sessão, ranking das 4 volatilidades, distribuição de dígitos,
  resumo do teste, sessões, operações recentes, eventos e regras.
- `public/strategy.js` — núcleo puro e testável da estratégia A:
  - Over 2 após o dígito 9 / Under 7 após o 0, contrato de 3 ticks;
  - filtro percentual (últimos 1.000 ticks): líder 0/1/2 só Under,
    7/8/9 só Over, 3–6 ou empate bloqueia;
  - começa na volatilidade de maior força do gatilho (10/25/50/75),
    reavalia após 2 vitórias limpas, troca + quarentena **só na sessão**
    após 2 derrotas seguidas ou 2+ nas últimas 5;
  - sessões com stop win **+US$ 2** e stop loss suave **−US$ 15**;
  - stake inicial **US$ 3**, payout simulado **40,5%**, derrota dobra,
    vitória divide por dois, repetição de recuperação a partir de US$ 24;
  - escada e ciclo atravessam sessões até voltar para US$ 3.
- `public/app.js` — WebSocket público
  (`wss://api.derivws.com/trading/v1/options/ws/public`, sem autenticação):
  histórico de 1.000 ticks por índice + assinatura ao vivo, reconexão
  automática, estado/histórico no `localStorage` do aparelho, CSV de sessões.
- `public/manifest.webmanifest`, `public/sw.js`, `public/icons/` — nome
  **Rich7**, ícone do 7 preto/dourado, `display: standalone`, cache só do
  app shell (nunca intercepta os ticks).
- `server.mjs` — servidor Node sem dependências, com **login Basic Auth**
  por variáveis de ambiente e cabeçalhos de segurança (CSP libera só o
  WebSocket público da Deriv).
- `test/` — testes da estratégia, do login do servidor e validação do pacote.
- `Dockerfile` e `render.yaml` — atalhos de deploy (opcionais).

## Rodar e testar localmente

```bash
cd ~/workspace/rich7-site
npm test    # estratégia + servidor + validação do pacote

# com login (recomendado, igual à produção):
RICH7_USER=antonio RICH7_PASSWORD='uma-senha-forte' npm start
# http://localhost:4173  (o navegador pede usuário e senha)

# só para olhar rápido, sem login (nunca exponha assim):
RICH7_ALLOW_NO_AUTH=1 npm start
```

Sem `RICH7_PASSWORD` (e sem o bypass local) o servidor se recusa a subir:
não existe senha no código nem no repositório.

## Publicar em HTTPS (privado)

PWA no iPhone exige **HTTPS**. Escolha **um** caminho; em todos, defina
`RICH7_USER` e `RICH7_PASSWORD` no painel do host (nunca no código):

1. **Render** (grátis/barato, roda o `server.mjs`): New → Web Service →
   conecte o repositório ou use o `render.yaml` incluído. Start command
   `node server.mjs`. No plano grátis o serviço dorme sem uso e demora a
   acordar — aceitável para uso pessoal. HTTPS automático no subdomínio
   `*.onrender.com`; domínio próprio é opcional.
2. **Railway / Fly.io** (barato, sempre ligado): deploy do `Dockerfile`
   incluído, variáveis de ambiente no painel, HTTPS automático.
3. **VPS próprio + Caddy**: `node server.mjs` atrás do Caddy com domínio
   próprio; o Caddy emite o certificado Let's Encrypt sozinho.
4. **Cloudflare Pages/Netlify/Vercel** (estático, sem o `server.mjs`):
   publique só a pasta `public/` e proteja o acesso com o recurso do host
   (ex.: Cloudflare Access com o seu e-mail). Sem essa proteção, qualquer
   pessoa com o link abre o simulador — o histórico é local de cada
   aparelho, mas o site deixa de ser privado.

> Planos e limites gratuitos mudam com frequência: confirme no site do
> host antes de criar a conta. Nenhuma conta foi criada por este pacote.

Domínio próprio (ex.: `rich7.seudominio.com`) é opcional em todos os
caminhos; o subdomínio do host já serve para instalar no iPhone.

## Instalar no iPhone

1. Abrir o endereço **HTTPS** no **Safari** e fazer o login.
2. **Compartilhar → Adicionar à Tela de Início**.
3. Confirmar nome **Rich7** e o ícone do 7 → **Adicionar**.

Abre em tela cheia, como app. Se trocar ícone/nome depois, remova o atalho
antigo e adicione de novo (o iOS não atualiza atalho existente).

## Limites conhecidos / diferenças do simulador atual

- **Só roda com a página aberta.** Fechar o app ou bloquear a tela pausa os
  ticks; ao reabrir, o histórico de 1.000 ticks é recarregado e uma
  operação que estava aberta é anulada (ticks perdidos), sem mexer na escada.
- **Histórico local por aparelho** (`localStorage`): não sincroniza entre
  iPhone e computador e não importa o histórico do simulador atual
  (artifact). CSV de sessões está disponível para exportar.
- Painel resumido: sem o painel completo de qualidade/risco, curva de
  lucro nem recortes por faixa de força/período do simulador atual.
  Tem resumo, recorte por volatilidade e por lado (Over/Under), sessões,
  operações e eventos.
- Stops e stake inicial fixos nesta versão (+2 / −15 suave / US$ 3 /
  payout 40,5% simulado, não é cotação real de contrato).
- Login é Basic Auth de um usuário só — suficiente para uso pessoal atrás
  de HTTPS; não é sistema de contas para terceiros.

## Bloqueios para publicar (decisões do Antônio)

1. Escolher o host (Render/Railway/Fly/VPS/estático com Access) e criar a
   conta — pode envolver custo pequeno conforme o plano.
2. Definir usuário e senha do login no painel do host.
3. (Opcional) domínio próprio.
4. Publicar, abrir no Safari do iPhone, instalar e rodar uma sessão de
   conferência comparando com o simulador atual.
