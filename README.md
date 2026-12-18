# UMAZUN STATE TRANSPORT SERVICES — API (Render + Prisma Postgres)

Rajistar Keke Napep, Taxi da Okada: masu tuƙi, ababen hawa, izini (permit), kuɗi da receipt, sitika mai QR,
dubawa, laifuka, tashoshi, ƙungiyoyi, korafi, rahotanni, da shafin tabbatarwa na kowa.
Node 22 / Express. Database: **Prisma Postgres**. Frontend: Whogohost.
Tables da General Manager na farko ana ƙirƙirar su **kai tsaye** idan server ya tashi. Ba sai ka gudanar da SQL ba.

## Lambobin rajista
`{STATE_CODE}/{PREFIX}/{SHEKARA}/{LAMBA}`: misali `UMZ/KKN/2026/000001` (Keke Napep), `UMZ/TXI/2026/000001` (Taxi),
`UMZ/OKD/2026/000001` (Okada), `UMZ/OPR/...` (mai tuƙi), `UMZ/PRM/...` (izini), `UMZ/RCT/...` (receipt),
`UMZ/STK/...` (sitika), `UMZ/INS/...`, `UMZ/OFN/...`, `UMZ/CMP/...`. Kowane prefix yana da jerin lambarsa a kowace shekara,
kuma ba a samun lamba iri ɗaya sau biyu ko da jami'ai biyu suna rajista a lokaci ɗaya.

## 1. Prisma Console (database)
1. console.prisma.io → ka buɗe database ɗinka → **Connect to your database** → **Generate new connection string**.
2. Ka kwafi string ɗin da ke farawa da `postgres://`:
   - **Pooled** (`pooled.db.prisma.io`) → `DATABASE_URL`
   - **Direct** (`db.prisma.io`) → `DIRECT_URL` (na zaɓi; idan ɗaya kake da shi, sa shi a `DATABASE_URL` kawai)
3. KAR ka yi amfani da wanda ke farawa da `prisma+postgres://`.

## 2. GitHub
Ka loda abin da ke cikin wannan folder (ba tare da `node_modules` da `.env` ba) zuwa sabon repo.

## 3. Render
New → **Web Service** → ka haɗa repo ɗin.
- Build Command: `npm install`
- Start Command: `npm start`
- Health Check Path: `/api/health`

Environment Variables:

| Suna | Daraja |
|---|---|
| `NODE_VERSION` | `22` |
| `NODE_ENV` | `production` |
| `DATABASE_URL` | pooled string daga Prisma Console |
| `DIRECT_URL` | direct string (na zaɓi) |
| `ADMIN_USERNAME` | sunan shiga na General Manager, misali `admin` |
| `ADMIN_PASSWORD` | kalmar sirri (aƙalla haruffa 12) |
| `JWT_SECRET` | dogon rubutu na bazuwar (aƙalla 32) |
| `FRONTEND_ORIGIN` | adireshin shafinka na Whogohost, misali `https://transport.umazun.com.ng` (babu `/` a ƙarshe; idan akwai biyu a raba da waƙafi) |
| `STATE_CODE` | `UMZ` (ko wani ɗan gajeren suna na jiha) |
| `PERMIT_MONTHS` | tsawon izini a watanni (tsoho: 12) |
| `REQUIRE_PAYMENT_FOR_PERMIT` | `true` idan ba a bayar da izini sai da receipt na Registration/Renewal |
| `ADMIN_NAME`, `ADMIN_EMAIL` | na zaɓi |

A Logs ya kamata ka ga:
```
[setup] Database tables are ready.
[setup] Administrator "admin" created.
[setup] Ready.
```
Ka buɗe `https://SUNAN-SERVICE.onrender.com/api/health` → `"database":"connected"`.

## 4. Matakin farko bayan shiga
1. Shiga da `ADMIN_USERNAME` da `ADMIN_PASSWORD`.
2. **Fees & revenue → Fee schedule**: ka saka kuɗin Registration, Renewal da Sticker Replacement na kowane rukuni (Keke, Taxi, Okada). Idan ba a saka ba, ba za a iya rubuta biya ba tare da buga adadi da hannu ba.
3. **Staff → Add staff**: ka ƙirƙiri ma'aikata da matsayinsu; za a nuna maka kalmar sirri ta wucin gadi sau ɗaya.
4. **Parks & routes**, **Unions**: ka saka tashoshi da ƙungiyoyi.

## 5. Mantawa da password na General Manager
Render → Environment: ka canza `ADMIN_PASSWORD`, ka ƙara `ADMIN_RESET_PASSWORD=true`, ka sake deploy. Bayan ka shiga, ka cire `ADMIN_RESET_PASSWORD`.

## Tsaro
- Shafin tabbatarwa na kowa (`/api/public/verify`) yana nuna rukuni, lamba, plate, kamfani, launi, matsayi da ranar ƙarewar izini kaɗai. Ba ya nuna suna, waya ko NIN.
- Hotuna ana ajiye su a database, ba a fayil ba, kuma sai wanda ya shiga ne zai gani.
- Kowane canji ana rubuta shi a Audit log. Kalmar sirri ana ɓoye ta (bcrypt). Ana iyakance yawan ƙoƙarin shiga da na shafin kowa.

## Matsaloli da mafita
- `DATABASE_URL is missing` → ba ka saka `DATABASE_URL` a Render ba.
- `starts with prisma+postgres://` → ka kwafi string mara `prisma+`.
- `ADMIN_PASSWORD must have at least 12 characters` → ka ƙara tsawon kalmar sirri.
- `FRONTEND_ORIGIN is required` / `This website address is not allowed` → `FRONTEND_ORIGIN` ba daidai yake da adireshin shafinka ba.
- Kuskuren SSL/certificate → ka ƙara `DB_SSL_NO_VERIFY=true` (na gaggawa kawai).
- Render kyauta yana bacci idan ba a amfani; buƙata ta farko tana ɗaukar kusan dakika 50.

## Abubuwan da ba a haɗa ba tukuna
Chat da notifications na ciki, shiga ta mai tuƙi da kansa (operator self-service), da ɗora fayilolin PDF/hoto na takardu (ana rubuta lambar takarda da ranar ƙarewarta ne kawai; hoton mai tuƙi kaɗai ake ɗora wa).
