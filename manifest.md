# Proof-Gated Dark Factory v2 — Operativni Manifest

> Glavni referentni dokument za učešće na **Starfield Labs × BAND Dark Factory Hackathon** (14.–21. decembar 2026; rok za predaju: **ponedeljak, 21. decembar u 18:00 CET / 17:00 UTC**).

---

## 1. Cilj i Strategija

Izgradnja determinističke, dokazno zaključane **Dark Factory** arhitekture unutar **BAND Desktop** okruženja sa lokalnim `OpenCode` seat-ovima i determinističkim MCP dokaznim motorom (`dark-factory-mcp`), pokretane isključivo **malim open-weight modelima** radi ravnopravnog učešća u oba nagradna fonda:

- **$2,000 Starfield Small Models** ($1,000 / $600 / $400)
- **$1,500 BAND Overall** ($750 / $500 / $250)
- **Dodatni budžet:** **$0**

Ključna konkurentska prednost je kombinacija **tvrdog verifikacionog sloja ispod agenata** (izolovana stabla bez `rebase`/`squash`, deterministička atestacija bez SHA-256 poređenja stdout-a, offline Docker provera, *log distillation*) i **Dual-L4 Twin Engine** unakrsne provere dve različite familije malih modela.

### Otvoreno pitanje sa Discorda (čeka zvaničnu potvrdu organizatora)

- [ ] **Tačna definicija „Small Models“ kategorije:** Potvrditi na Starfield Labs (`#darkfactory-participants-chat`) / BAND (`#starfield-dark-factory-hackathon`) Discord-u tačan plafon parametara (npr. ≤ 7B, ≤ 14B ili ≤ 32B), tretman MoE modela (aktivni vs. ukupni parametri) i pravilo mešanja dve familije modela po seat-ovima.

---

## 2. Infrastruktura — Dual-L4 Twin Engine (200 CU)

### Lokalna radna stanica

- **OS / Desktop:** Arch Linux (Omarchy / Hyprland Wayland)
- **Hardver:** Ryzen 5, 16 GB RAM, NVIDIA RTX 3050 4 GB VRAM (rezervisana za hardversko snimanje ekrana preko `gpu-screen-recorder` NVENC uz <1% CPU opterećenja; tokom zvaničnih run-ova **ne dižemo** lokalne LLM modele u RAM/VRAM!)
- **Instalirani alati:** `Node v26.13.1`, `Docker 29.9.2`, `OpenCode v2.4.5`, `Python 3.14` + `uv` (sa Python 3.12 venv-om za `harness`), `cloudflared`, `gh`.

### Dva Google Colab Pro naloga (200 CU ≈ 42–44h rada na L4 24 GB VRAM)

- **Obavezna izolacija browser profila:** Nalog #1 i Nalog #2 se uvek drže u **strogo odvojenim browser profilima** kako Google kolačići ne bi pomešali sesije i ubili WebSocket jednog taba.
- **Asimetrična potrošnja:** Tokom razvoja/probi koristimo 1 L4 (`~30 CU`), a tokom zvaničnog takmičenja (14.–18. dec) radimo **5–6 kompletnih Dual-L4 run-ova** (`~140 CU`), uz `~26 CU` rezerve.
- **Raspodela po GPU instancama tokom zvaničnih run-ova:**
  - **`Colab L4-A` (24 GB VRAM, Model Familija #1, `32k` kontekst, `vLLM` + `cloudflared`)** → opslužuje **`Builder`** i **`Coordinator`** seat-ove.
  - **`Colab L4-B` (24 GB VRAM, Model Familija #2, `32k` kontekst, `vLLM` + `cloudflared`)** → opslužuje **`Spec-Auditor`** i **`Verifier`** seat-ove (nezavisna druga familija modela hvata zajedničke slepe tačke prve familije, uz pravi paralelni rad za kraći *delivery time*).

### Lokalni `llm-proxy.mjs` (`http://127.0.0.1:8080/v1`)

- **Rutiranje po modelu:** Preslikava deklarisani `Model:` svakog seat-a na odgovarajući Colab `cloudflared` URL (`L4-A` ili `L4-B`).
- **`upstreams.json` hot-reload:** Pri svakom *retry*-ju čita sveži `upstreams.json` (omogućava zamenu tunela uživo bez prekida BAND sesije, sa čekanjem do 90s pre prelaska na fallback).
- **3-slojni otpor i `429` zaštita:** API fallback se uključuje tek kao 3. sloj ako oba retry pokušaja padnu, koristi **FIFO red (`maxConcurrency = 1`)** + poštovanje `Retry-After` zaglavlja, i sme da gađa **isključivo isti ili manji small open-weight model** (nikada veliki model!).
- **Evidencija:** Svaki poziv i eventualni fallback se upisuju u `logs/llm-usage.jsonl` radi transparentnosti u `FACTORY.md`.

---

## 3. Tvrda Pravila, `harness` Kapije i Diskvalifikatori

Prema zvaničnim pravilima hakatona, BAND `harness` kodu (`check.py`, `docker_driver.py`, `vocabulary.py`) i potvrdi glavnog sudije Ofera Mendelevitcha (`ofermend`, 5. dec 2026):

### Obavezne kapije i format predaje

1. **Lokalni BAND Desktop `OpenCode` seat-ovi (obavezno):** Eksterni remote `@band-ai/sdk` agenti se **ne računaju** u 3+ obavezna seat-a. Sva dodatna deterministička logika ide kroz **MCP server (`dark-factory-mcp`)** prikačen lokalnim `OpenCode` seat-ovima.
2. **Struktura predajnog repozitorijuma (`runs/<id>/result/`):**
   - `README.md` — tim, izabrani track i uputstvo za čitanje repozitorijuma.
   - `FACTORY.md` — arhitektura seat-ova, dizajn odluke, troškovi/tokeni, preuzeti moduli iz `Agent 2.0` i `Palimpsest` (MIT), i kako fabrika hvata i oporavlja loš kod.
   - `mandates/<seat>.md` — po jedan fajl nazvan tačno po imenu seat-a u sobi; svaki mora počinjati sa:
     ```text
     Harness: OpenCode
     Model: <exact-model-id>
     ```
     *(opciono `Effort: <level>`).*
   - `room.json` (ili `room-1.json`..`room-4.json` ako soba udari u limit od 50.000 događaja) — **neizmenjen** fajl skinut preko Band Web konzole (`⋮ → Open in Band → ⋮ → Download → Download full session`). Mora sadržati najmanje 3 seat-a i dvosmernu razmenu `@[[seat_id]]` poruka (`A → @B` i `B → @A`) kroz `mentions` argument alata (`jam_send` / `jam_reply_to_message`).
   - `usage.json` — izveštaj potrošnje tokena po modelu.
   - `stage-1/` .. `stage-4/` — kompletan samostalan servis po fazi (`Dockerfile`, `RUN.md` i izvorni kod), **bez `.git` podfoldera unutra**, bez symlinkova i bez *overshoot*-a (folder `stage-N/` mora proći testove `1..N`, ali ne sme proći ceo test suite faze `N+1`).
3. **Čista Git istorija bez prekrajanja:**
   - Strogo su zabranjeni `git rebase`, `git commit --amend` i `git squash` nad commit-ovima koje su napravili seat-ovi — sudije porede SHA heševe iz `room.json` sa `git log`-om!
   - Pred početak zvaničnog run-a obavezni su: nova čista BAND soba, nov prazan `result` repo, prazan `MEMORY.md` i **Reset/Unbind** svih `OpenCode` seat-ova u BAND Desktop-u (workaround za poznati Linux reattach bug).
   - Posle prvog dispatch-a: **nulta ljudska intervencija** (bez poruka, odobravanja ili ručnih popravki koda).
4. **Docker & Mrežna izolacija (`harness/docker_driver.py`):**
   - `docker build` **ima pristup mreži** za instalaciju zavisnosti (`npm ci`, `pip install`).
   - Runtime (`--mode isolated`) startuje na `--internal` Docker mreži **bez izlaza na internet** (`--cpus 2`, `--memory 2g` ili `3g`, `-e PORT=8080`) i mora vratiti **`GET /health` → `200 {"status": "ok"}`** u roku od 60s.

### Diskvalifikatori (nulta tolerancija)

- **Mandat sa task-specifičnim detaljima:** `harness/vocabulary.py` skenira `mandates/*.md` i automatski obara svaki `/endpoint`, `snake_case` ili `kebab-case` identifikator iz zadatka (čak i opšte poput `not_found`, `malformed_request`, `validation_failed`). Mandati moraju proći „test tuđeg projekta“ i koristiti isključivo čistu opštu prozu.
- **Kod pisan samo za javne testove (ili ručno pisan kod):** Javni testovi čine samo 5%–16% sudijinog suite-a; implementacija mora pratiti kompletnu specifikaciju `stage-N.md`.
- **Video bez snimka BAND Desktop sobe:** Zvanična predaja zahteva direktan upload MP4/WebM fajla (≤ 5 min, < 300 MB) sa snimkom BAND sobe u radu i walkthrough-om.
- **Servis koji ne startuje iz čistog kontejnera (`stage-1/`).**

---

## 4. Arhitektura 4 Seat-a i Fizička Izolacija (`OpenCode v2.4.5` + `dark-factory-mcp`)

Svi seat-ovi komuniciraju isključivo preko BAND Desktop sobe (`jam_send` do 512 KiB pre završnog `jam_reply_to_message` od max 16k karaktera / `jam_no_reply`, uz eksplicitno navođenje `"mentions"` niza). Dugačke specifikacije se čitaju direktno sa diska, ne lepe se u poruke.

| Seat | `cwd` (Radni direktorijum) | Model / GPU | `OpenCode` dozvole (`opencode.json`) | Odgovornost |
| --- | --- | --- | --- | --- |
| **1. `Coordinator`** | `runs/<id>/scratch/seats/coordinator/` | Familija #1 (`L4-A`) | `edit: deny`, `bash: deny`, `question: deny` | Vodi faze `1 → 4` strogo redom (otvara `stage-(N+1).md` tek po pečaćenju `stage-N`); priprema folder preko MCP-a; rešava eskalacije posle 3 pada. |
| **2. `Builder`** | `runs/<id>/result/` *(jedini u predajnom Git stablu)* | Familija #1 (`L4-A`) | `question: deny`, `doom_loop: deny` | Implementira kod, `Dockerfile` i `RUN.md` u `stage-N/`; predaje čist commit SHA preko `factory_commit_candidate` (sprečava `.git/index.lock` i curenje scratch fajlova). |
| **3. `Spec-Auditor`** | `runs/<id>/scratch/seats/spec-auditor/` | Familija #2 (`L4-B`) | `external_directory: deny`, `question: deny` | **Fizički slep** za `Builder`-ov kod (`factory_prepare_stage` mu kopira samo `spec/stage-N.md`); piše nezavisne *black-box* HTTP + concurrency testove (25+ paralelnih zahteva) za pokrivanje skrivenih 85%–95% testova sudija. |
| **4. `Verifier`** | `runs/<id>/scratch/seats/verifier/` | Familija #2 (`L4-B`) | `edit: deny`, `bash: deny`, `question: deny` | Pokreće deterministički `factory_verify_stage` nad zamrznutim `commit SHA` (Docker `--internal` + javni testovi + slepi `Spec-Auditor` testovi), sprovodi **3-strike Anti-Loop**, destiliše greške (≤ 25 linija) i upisuje dokazane konvencije u `MEMORY.md`. |

### MCP Pravila (`dark-factory-mcp`)

- **Plitke šeme:** Svaki alat prima najviše 1–3 primitivna skalarna argumenta (`stage: integer`, `commit_sha: string`, `summary: string`) — bez ugnježdenih objekata radi 100% stabilnosti na malim modelima.
- **Timeout zaštita:** Podrazumevani MCP timeout u `OpenCode v2.4.5` je samo **5000 ms (5s)**! Svi profili postavljaju `mcp.timeout.execution: 600000` (10 min), uz opciju *long-polling* obrasca (`verify_start` / `verify_wait`) ako BAND `jamd` daemon nameće kraći limit.

---

## 5. Mapa Direktorijuma (`/home/gru/Projects/Dark-Factory`)

```text
Dark-Factory/
  manifest.md               # Ovaj operativni plan i čekliste (u git-u)
  .gitignore                # Isključuje bin/*.AppImage, arena/, runs/, logs/, tajne
  bin/                      # jam-amd64.AppImage (gitignored)
  scripts/
    start-band-desktop.sh   # Pokreće BAND Desktop uz WEBKIT_DISABLE_DMABUF_RENDERER=1
  factory/
    package.json            # Node ESM (>=22), 0 spoljnih zavisnosti za jezgro
    spike/                  # Day 1 spike-mcp.mjs za testiranje timeouta i alata
    src/                    # llm-proxy, stage-workspace, attest-runner, memory, docker-gate, distiller, mcp
    tests/                  # node --test jedinice i integracioni testovi
    mandates/               # Master generički mandati (coordinator, builder, spec-auditor, verifier)
  colab/                    # Dual-L4 vLLM + cloudflared notebook skripte
  arena/                    # Klonirani band-ai/tlv-buildathon-2026 + .venv (gitignored)
  runs/                     # Izolovani run-ovi: runs/<id>/result/ i runs/<id>/scratch/ (gitignored)
  logs/                     # llm-usage.jsonl i dijagnostika (gitignored)
```

---

## 6. Detaljan Plan po Danima (6. – 21. decembar 2026)

### FAZA I — Postavljanje temelja i dokaznog MCP motora (`0 CU`)

#### Dan 1 — Nedelja, 6. decembar: BAND Desktop + `OpenCode` Spike i Zvanični Poligon
- [x] Kreiranje strukture `/home/gru/Projects/Dark-Factory`, `manifest.md` i `.gitignore`
- [x] Preuzimanje `jam-amd64.AppImage` i `scripts/start-band-desktop.sh` (`WEBKIT_DISABLE_DMABUF_RENDERER=1`)
- [x] Kloniranje `band-ai/tlv-buildathon-2026` u `arena/`, podešavanje `.venv` + Chromium + provera `harness check` i `harness run --track toy --stage 1 --mode isolated`
- [x] Izrada i unit testiranje `factory/spike/spike-mcp.mjs` (`spike_ping`, `spike_sleep`) + verifikacija per-seat `opencode.json` profila (`opencode mcp list` sa `execution: 600000` i `permissions`)
- [ ] *(Interaktivno — korisnik)* Pokretanje `./scripts/start-band-desktop.sh`, prijava na BAND nalog, paljenje OpenCode integracije, testiranje dvosmernog `@handle` handoff-a i 90s MCP poziva u sobi, kao i postavljanje pitanja o Small Models granici na Discordu

#### Dan 2 — Ponedeljak, 7. decembar: `llm-proxy.mjs` i Adaptacija Modula iz `Palimpsest` / `Agent 2.0`
- [ ] `factory/src/llm-proxy.mjs` (`127.0.0.1:8080/v1`): Dual-L4 rutiranje po modelu, `upstreams.json` hot-reload, FIFO red (`maxConcurrency = 1` + `Retry-After`) za small-model API fallback, beleženje u `logs/llm-usage.jsonl`
- [ ] `factory/src/stage-workspace.mjs`: bezbedno kopiranje `stage-(N-1)/` → `stage-N/`, uklanjanje `.git`, zaštita starijih faza i `Builder`-ov commit bez `rebase`/`amend`/`squash`, uz strogo razdvajanje `result/` i `scratch/`
- [ ] `factory/src/attest-runner.mjs`: izolovana atestacija nad zamrznutim `commit SHA` (exit kod `0`, bez SHA-256 poređenja stdout-a)
- [ ] `factory/src/memory-channel.mjs`: lagani atomski (`tmp + renameSync`) `MEMORY.md` kanal (≤ 150 linija) + `reset` pred zvanični run
- [ ] Unit testovi (`node --test`) za sve nove module

#### Dan 3 — Utorak, 8. decembar: `docker-offline-gate.mjs`, `log-distiller.mjs` i `dark-factory-mcp.mjs`
- [ ] `factory/src/docker-offline-gate.mjs`: `Dockerfile`/`RUN.md` provera, `docker build`, start na `--internal` mreži (`--cpus 2 --memory 2g -e PORT=8080`), `GET /health` check (≤ 60s), kumulativni testovi `1..N` + cleanup
- [ ] `factory/src/log-distiller.mjs`: destilacija grešaka na ≤ 25 relevantnih linija + istorija neuspelih pokušaja
- [ ] `factory/src/dark-factory-mcp.mjs`: 5 plitkih alata (`factory_prepare_stage`, `factory_commit_candidate`, `factory_register_spec_tests`, `factory_verify_stage` sa 3-strike Anti-Loop-om, `factory_seal_stage`) + integracioni test sa `OpenCode`

---

### FAZA II — 4 Seat-a, Dual-L4 Colab vLLM i Stres-Test (`~30 CU`)

#### Dan 4 — Sreda, 9. decembar: Postava 4 Seat-a i Generički Mandati (`0–5 CU`)
- [ ] Pisanje generičkih mandata (`coordinator.md`, `builder.md`, `spec-auditor.md`, `verifier.md`) sa `Harness: OpenCode` i `Model:` zaglavljima i pravilima za `jam_send` / `jam_reply_to_message`
- [ ] Podešavanje zaključanih per-seat `opencode.json` profila i odvojenih `Working directory` putanja u BAND Desktop-u
- [ ] Prolazak `mandates/*.md` kroz `vocabulary.py` / `harness check` (0 prekršaja)

#### Dan 5 — Četvrtak, 10. decembar: Colab Pro L4 `vLLM` i Autonomni 4/4 Run na `toy` Poligonu (`~15 CU`)
- [ ] Priprema `colab/` notebooka (`vLLM` + `cloudflared` tunel + `upstreams.json` šablon) za najjači dozvoljeni mali coding model
- [ ] Potpuno autonomni 4/4 run na `toy` zadatku iz jedne početne poruke
- [ ] Eksport `room.json` i prolaz `harness check` + `harness run --track toy --all --mode isolated`

#### Dan 6 — Petak, 11. decembar: Chaos / Stres-Test i Zamrzavanje Mandata (`~15 CU`)
- [ ] Kratki Dual-L4 test + simulacija pucanja tunela (proxy hot-reload / FIFO fallback), pokušaja izmene stare faze, `.git` podfoldera i 3-strike eskalacije
- [ ] Probni Stage 1 na istorijskom `dispatch` zadatku iz `arena/tlv-buildathon-2026` radi kalibracije konteksta i brzine
- [ ] Zamrzavanje mandata git tagom `mandates-frozen-pre-reveal` pre objave zvaničnog zadatka

---

### FAZA III — Otkrivanje Zadatka i Priprema Okruženja (`0–4 CU`)

#### Dan 7–8 — Subota–Nedelja, 12.–13. decembar: Analiza Zadatka i Keširanje (`0–4 CU`)
- [ ] Čitanje objavljenog zadatka (~12. dec) **bez dodavanja task-specifičnih detalja u mandate**
- [ ] Provera nejasnoća na javnom Discord-u, `docker pull` baznih slika i proba `gpu-screen-recorder` snimanja BAND Desktop prozora

---

### FAZA IV — Zvanični Build Window (`~140 CU` Dual-L4)

#### Dan 9 — Ponedeljak, 14. decembar (od 18:00 CET): Kick-off i Zvanični Run #1 (`~35 CU`)
- [ ] Kick-off stream: preuzimanje zvaničnih faza/testova, unos BAND Pro promo koda, potvrda modela i težina
- [ ] Pre-Run Checklist: odvojeni browser profili za `L4-A` i `L4-B`, **Reset/Unbind OpenCode seat-ova**, nova prazna soba, prazan `result` repo, prazan `MEMORY.md`, uključen `gpu-screen-recorder`
- [ ] Pokretanje i završetak Zvaničnog Run-a #1 (sigurnosna baza prvog dana)

#### Dan 10–11 — Utorak–Sreda, 15.–16. decembar: Forenzika i Zvanični Run #2 (`~55 CU`)
- [ ] Analiza padova iz Run-a #1 i isključivo **generička** unapređenja fabrike (`log-distiller`, MCP provere, proxy stabilnost) uz obavezni `harness check`
- [ ] Čist Zvanični Run #2 od nule (nova soba, nov repo, prazan `MEMORY.md`, snimanje)

#### Dan 12–13 — Četvrtak–Petak, 17.–18. decembar: Optimizacija Brzine i Šampionski Run #3 (`~50 CU`)
- [ ] Fino podešavanje paralelizma (`Builder` na `L4-A` || `Spec-Auditor` na `L4-B`) radi kraćeg *delivery time*-a u `room.json`
- [ ] Čist Zvanični Run #3 od nule i izbor najboljeg kompletnog run-a (njegov repo sa neizmenjenom git istorijom + njegov `room.json` + njegov video)

---

### FAZA V — Verifikacija iz Čistog Klona, Video, PDF i Predaja (`0 CU`)

#### Dan 14 — Subota, 19. decembar: `FACTORY.md` i „Judge Simulation“ nad Čistim Klonom
- [ ] Pisanje `README.md`, `FACTORY.md` (arhitektura, troškovi iz `llm-usage.jsonl` + `usage.json`, poreklo modula iz `Agent 2.0` i `Palimpsest`, primeri uhvaćenih bagova)
- [ ] Čist klon sa GitHub-a u `/tmp/judge-clean-clone`:
  - `harness check` → `0 problem(s)`
  - `docker build --no-cache --pull` za svaki `stage-N/Dockerfile`
  - `harness run --all --mode isolated` + ručni UI/API test prema `stage-N/RUN.md`

#### Dan 15 — Nedelja, 20. decembar: Demo Video i PDF Prezentacija
- [ ] Montaža `demo.mp4` (≤ 5 min, < 300 MB) sa obaveznim snimkom BAND Desktop sobe u radu + demonstracijom izolovanog servisa
- [ ] Izrada kratke PDF prezentacije (8–10 slajdova, < 50 MB)

#### Dan 16 — Ponedeljak, 21. decembar (do 12:00 CET — 6h pre roka u 18:00 CET)
- [ ] Finalna kontrola svih diskvalifikatora i predaja na Starfield Labs portalu najkasnije do podneva
