# Proof-Gated Dark Factory v2.2 — Operativni Manifest

> Glavni referentni dokument za učešće na **Starfield Labs × BAND Dark Factory Hackathon** (14.–21. decembar 2026; rok za predaju: **ponedeljak, 21. decembar u 18:00 CET / 17:00 UTC**). Zvanični paket [`arena/starfield-buildathon-2026`](file:///home/gru/Projects/Dark-Factory/arena/starfield-buildathon-2026) (`d21d7bc`, track `exposure`, `54/54` SHA-256 potvrđeno) preuzet i verifikovan (**`90/90` testova zeleno**).

---

## 1. Cilj, Merljiva Strategija i Izvori Pravila

Izgradnja determinističke, dokazno zaključane **Dark Factory** arhitekture unutar **BAND Desktop** okruženja u **3-Frontier Multi-Harness** postavi (`Codex` / DeepSeek + `Antigravity` ACP / `Gemini 4 Hydrogen (High)` + `Codex` ChatGPT pretplata / `gpt-6.2-sol High`) sa determinističkim MCP dokaznim motorom (`dark-factory-mcp`) i Colab `~265.6 CU` (`L4`/`A100`/`G4`) kao rezervom za samohostovane modele, radi ravnopravnog učešća u oba nagradna fonda *(napomena: 10. decembra organizatori su ukinuli `≤ 32B` Small Models ograničenje i otvorili oba fonda za sve modele)*:

- **$2,000 Starfield General Prizes** ($1,000 / $600 / $400) *(ranije „Small Models”, od 10. dec otvoreno za sve modele)*
- **$1,500 BAND Overall** ($750 / $500 / $250)
- **Dodatni API budžet:** **$0** *(uz postojeće DeepSeek / NVIDIA NIM / Groq ključeve i Colab `~265.6 CU`)*

Umesto neproverenih tvrdnji o jedinstvenosti arhitekture, svaki run automatski proizvodi `metrics.json` sa izmerenim ishodima po modelu i ulozi (*stages passed*, *wall-clock* vreme po fazi, tokeni i CU po nalogu, broj grešaka koje je slepi `Spec-Auditor` uhvatio pre isporuke, broj 3-strike eskalacija). U `FACTORY.md` poredimo izmerene rezultate između Run #1, #2 i #3.

### Zvanični odgovori organizatora sa Discorda (7. decembar 2026 — zaključano)

- [x] **Pitanje 1 (Small Models prag & MoE):** **`<= 32B` ukupnih parametara** (za MoE se broje **ukupni** parametri, ne aktivni; npr. `gpt-oss-20b` se kvalifikuje).
- [x] **Pitanje 2 (Svi seat-ovi & deklaracija):** **Svi** seat-ovi moraju koristiti mali model (`<= 32B`) za *Small Models* nagradu. Model svakog seat-a navodi se u `FACTORY.md` (i `mandates/*.md`), a sudije proveravaju poklapanje sa `room.json` eksportom.
- [x] **Pitanje 3 (Self-hosting / API):** Nema model kredita u ovoj ediciji; self-hosted/lokalni modeli (uključujući naš Colab T4 `vLLM`) potpuno su validni za sve nagrade. Tokom razvoja agenti normalno pozivaju model API-je.
- [x] **Pitanje 4 (Oba fonda):** **Da** — jedna prijava može osvojiti nagradu **i** u BAND Overall **i** u Starfield Small Models fondu.
- [x] **Pitanje 5 (Restart & offline `docker build`):** Restart srušenog seat-a ili BAND daemona je dozvoljen dokle god niko ne šalje poruke i ne menja mandate. **KLJUČNO NOVO PRAVILO:** **`docker build` takođe radi BEZ MREŽE (`--network=none`)** — sve zavisnosti moraju biti spakovane unutra (ili čist stdlib bez `pip`/`npm` mreže tokom builda)!

### Dodatna zvanična pojašnjenja organizatora (Steve, Discord — 9. decembar 2026)

- [x] **Više run-ova i vežbanje pre kick-offa:** Dozvoljeno je eksperimentisanje i više run-ova tokom nedelje (uključujući čitanje zadatka i testiranje setup-a ~2 dana pre kick-offa uz generičke mandate). Računa se isključivo predati run, koji **mora početi posle kick-offa** (14. dec, 18:00 CET) u **novoj, čistoj BAND sobi**.
- [x] **Offline build & bazna slika:** `docker pull` javne bazne slike (npr. `python:3.12-alpine` / `python:3.12-slim`) pa `docker build --network none` je zvanično potvrđeno i dozvoljeno. Tačne faze, testovi, CPU/RAM limiti i težine bodovanja objavljuju se na kick-offu.
- [x] **Jedna poruka & zadatak u fajlu (BAND limit 5.000 karaktera):** Posao se zadaje jednom porukom za ceo run; potpuno je dozvoljeno staviti tekst zadatka u fajl(ove) u radnom folderu i poslati kratku poruku `Coordinator`-u da ih pročita i podeli po fazama.
- [x] **Dodatni artefakti u predajnom repou:** Test skripte (`Spec-Auditor`), beleške agenata (`MEMORY.md`), `metrics.json` i run logovi su **dobrodošli** u javnom GitHub repozitorijumu.
- [x] **Predaja bez live demo URL-a & PDF preporuka:** Forma traži: ime tima, naziv projekta, opis, **PDF prezentaciju** (≤ 50 MB, bez limita strana i bez obaveznih sekcija; preporuka organizatora: *band & seat-ovi, kako ide handoff, koje faze su prošle i šta je puklo*), **demo video** (≤ 5 min) i **javni GitHub repo**. Live demo URL nije potreban.

### VELIKA PROMENA PRAVILA (`wbz` & `Steve`, Discord + sajt — 10. decembar 2026)

- [x] **Ukinuta kategorija malih modela (`≤ 32B` prag više NE važi):** `wbz` (10. dec, 13:14 CET) i ažurirani sajt potvrđuju: *"All models are allowed. Focus on open-weight models through an API, and running a model locally is optional."* / *"No more small-model category. You can pick whichever model fits your idea best. If you asked about small models earlier, you no longer need to use one."*
- [x] **Starfield `$2,000` sada su *General Prizes* (`$1,000 / $600 / $400`) + BAND `$1,500` (`$750 / $500 / $250`):** `Steve` (10. dec, 16:22 CET) potvrdio da se open-weight i zatvoreni modeli ocenjuju jednako (*"It doesn't matter, whichever option works for you"*).
- [x] **Kick-off & Live Q&A, BAND Pro kod i YouTube video:** Kick-off je **ponedeljak, 14. decembar u 18:00 CET (`17:00 UTC`)** na Starfield Labs Discord **Main Stage**-u (dele se faze, testovi i težine bodovanja; `ofermend` daje **BAND Pro promo kod** na kick-offu). Zadatak još nije objavljen zaključno sa 11. dec uveče (očekuje se ~12. dec uz email + site notifikaciju). Demo video (≤ 5 min, sa obaveznim snimkom BAND Desktop sobe) prihvata **YouTube link ili direktan upload**. Proglašenje pobednika: kraj prve nedelje januara.
- [x] **Struktura mandata iz tutorijala (`write-agent-mandate-ai-hackathon-team`):** organizatori preporučuju 4 jasna naslova (`## Owns`, `## Picks up work`, `## Passes work on`, `## Says no when`) + strogi generički test (*„da li drugi tim za potpuno drugačiji zadatak može koristiti mandate kakvi jesu”*).

**Prilagođena 3-Frontier multi-harness strategija (11.–13. decembar — bez `≤ 32B` ograničenja, mapiranje modela i provajdera):**
- **`Coordinator` + `Verifier` (Familija #1 — `Codex` `codex-app-server` + `DeepSeek API`):** `deepseek-flash` (Coordinator) i `deepseek-flash-verifier` (Verifier — lokalni alias u `upstreams.json` ka `https://api.deepseek.com/v1` `deepseek-flash` sa nezavisnim `maxConcurrency: 2` slotom, dok `mandates/spike-verifier.md` deklariše stvarni `Model: deepseek-flash`; oba bez shell-a uz `-c features.shell_tool=false`) preko `~/.codex-dark-factory` → `llm-proxy.mjs`.
- **`Builder` (Familija #2 — `Antigravity` `agy acp` + Google Gemini 4):** `gemini-4-hydrogen` (`thought_level: high` / `Gemini 4 Hydrogen (High)`) u izolovanom `~/.gemini-df-builder` (`scripts/setup-agy-home.sh` + `scripts/agy-df-builder.sh`), sa isključivo `factory` MCP serverom (`DF_SEAT_ROLE=builder`) i Builder mandatom u `config/GEMINI.md`.
- **`Spec-Auditor` (Familija #3 — `Codex` `codex-app-server` + OpenAI ChatGPT pretplata):** `gpt-6.2-sol` (`--runtime-effort high`, `--runtime-auth subscription`, `-c features.shell_tool=false`, sada podržan i u `starfield-buildathon-2026/harness/usage.py` `PRICES`) u izolovanom `~/.codex-df-chatgpt` (`scripts/codex-df-chatgpt-seat.sh`, bez `llm-proxy.mjs` i bez globalnog `agents_gpt.md`), za 0 korelisanih slepih tačaka naspram `Builder`-a.
*(Napomena: `twilightster` pitao 11. dec da li BAND routine od strane Lead agenta spada u steering — bez odgovora organizatora, ne oslanjamo se na to. API + Colab `~265.6 CU` sa `L4`/`A100` ostaju spremni kao puna lokalna/cloud rezerva.)*

### Tabela izvora pravila i status provere

| Pravilo / Referenca | Izvor | Status | Datum / Napomena |
| --- | --- | --- | --- |
| Datumi, nagrade ($3,500), 3 kriterijuma bodovanja, opšti diskvalifikatori | `starfieldlabs.ai/ai-hackathons/dark-factory-hackathon` | **[V]** Verifikovano i ažurirano | 11. dec 2026 |
| Opšta pravila predaje (YouTube link ili MP4/WebM upload ≤ 5 min, editovan OK, mora pokazati BAND Desktop sobu, PDF ≤ 50 MB) | `starfieldlabs.ai/ai-hackathons/dark-factory-hackathon` + `/hackathon-rules` | **[V]** Verifikovano | 11. dec 2026 |
| Small Models prag `<= 32B` ukupnih parametara | `wbz`, Discord (7. dec) | **[ZASTARELO — 10. dec]** | Ukinuto odlukom organizatora 10. dec! |
| **Ukinuta Small Models kategorija; svi modeli dozvoljeni (API open-weight fokus, lokalno opciono; open vs closed jednako bodovani); Starfield $2,000 = General prizes; Main Stage kick-off (14. dec 18:00 CET)** | `wbz` & `Steve` (Discord) + `starfieldlabs.ai` | **[V]** Verifikovano | **10.–11. dec 2026** |
| **`docker build --network=none`** (i build i runtime bez mreže — spakovati sve zavisnosti ili čist stdlib) | Organizator, Discord | **[V]** Verifikovano | 7. dec 2026 — **kritična razlika u odnosu na `tlv-buildathon-2026`!** |
| Restart srušenog seat-a/daemona dozvoljen bez slanja poruka i bez izmene mandata; BAND free plan bez kartice | Organizator, Discord | **[V]** Verifikovano | 7. dec 2026 |
| Više run-ova tokom nedelje, vežbanje na zadatku 2 dana ranije (predati run kreće posle kick-offa u čistoj sobi), zadatak u fajlu (< 5.000 char BAND limit), bez live demo URL-a, dodatni testovi/logovi dobrodošli u repou, PDF preporuka | Steve (Organizator), Discord | **[V]** Verifikovano | 9. dec 2026 |
| Obavezni lokalni BAND Desktop agenti + MCP/skills umesto remote SDK-a | Ofer Mendelevitch (`ofermend`), BAND Discord `#band-desktop` | **[V]** Verifikovano | 5. dec 2026 |
| Struktura `harness`-a (`check.py`, `docker_driver.py`, `vocabulary.py`, `usage.py`, `room.json`, 50k limit) | Sestrinski paket `band-ai/tlv-buildathon-2026` | **[M]** Sestrinska referenca | Obavezan `diff` čim zvanični paket izađe (~12./14. dec) |

---

## 2. Infrastruktura, Usaglašen CU Budžet (200 CU) i `usage.py` Zaštita

### Lokalna radna stanica

- **OS / Desktop:** Arch Linux (Omarchy / Hyprland Wayland)
- **Hardver:** Ryzen 5, 16 GB RAM, NVIDIA RTX 3050 4 GB VRAM (rezervisana za hardversko snimanje ekrana preko `gpu-screen-recorder` NVENC; tokom zvaničnih run-ova **ne dižemo** lokalne LLM modele u RAM/VRAM).
- **Zaštita od gašenja ekrana i OOM-a:** Svaki duži *hands-off* run i snimanje pokreću se pod **`systemd-inhibit --what=idle:sleep:handle-lid-switch`** kako Hyprland idle/lock ne bi prekinuo snimanje BAND prozora. Pre kick-offa radimo obavezan 60-minutni *soak test* pod punim opterećenjem (RAM, swap, disk, prozor snimka).
- **Instalirani alati:** `Node v26.13.1`, `Docker 29.9.2`, `Codex CLI 0.174.0`, `OpenCode v2.4.5`, `Python 3.14` + `uv` (sa Python 3.12 `.venv` za `harness`), `cloudflared`, `gh`, `band 0.5.2`.

### Dva Google Colab Pro naloga (200 CU ukupno — `2 × Tesla T4 15.3 GB`, simetrična potrošnja)

- **Izolacija browser profila i Colab ToS:** Nalog #1 (`100 CU`) i Nalog #2 (`100 CU`) uvek se drže u **strogo odvojenim browser profilima**. Svaki nalog koristi isključivo sopstveni plaćeni CU saldo za dodeljene seat-ove (bez preusmeravanja radi zaobilaženja limita), težine modela keširaju se na Google Drive-u radi brzog starta bez trošenja CU na skidanje, a skripta na kraju run-a automatski poziva `runtime.unassign()` da T4 ne ostane aktivan.
- **Usaglašena CU matematika** (potvrđen hardver na oba naloga: **Tesla T4 15.3 GB VRAM**, `~1.9 CU/h` po T4; Dual-T4 ≈ `3.8 CU/h` ukupno → `~197.7 CU` preostalo = **~52 sata Dual-T4 rada**):
  - **Faza I (6.–8. dec):** `~2.3 CU` potrošeno (verifikovani permanentni Cloudflare Named Tuneli `df-l4-a.ig-systems.rs` i `df-l4-b.ig-systems.rs` + T4 vLLM testovi).
  - **Faza II (9.–11. dec):** `~15–20 CU` (4/4 `toy`, 60-min soak test, Dual-T4 failover i `dispatch` Stage 1), tako da **oba naloga uđu u 14. decembar sa po ~88–90 CU** (`~175+ CU` ukupno).
  - **Faza IV (14.–18. dec):** **4+ kompletna Dual-T4 zvanična run-a** (`~15 CU` po 4h Dual-T4 run-u → ogroman bezbednosni jastuk od `> 100 CU`!).
  - **Obavezni `logs/cu-ledger.md`:** Beleži početno i završno stanje CU na oba naloga, trajanje i namenu za svako paljenje.
- **Raspodela po GPU instancama tokom zvaničnih Dual-T4 run-ova (2 nezavisne familije modela, oba ≤ 32B, empirijski verifikovano 7. dec):**
  - **`Cortex` (`T4-A`, 15.3 GB VRAM, `https://df-l4-a.ig-systems.rs`, `Qwen/Qwen3-14B-AWQ`, `14B`, `--dtype half --enforce-eager --gpu-memory-utilization 0.94 --max-model-len 12288 --tool-call-parser hermes`, `enable_thinking: false`)** → opslužuje **`Coordinator`**, **`Builder`** i fizički slepog **`Spec-Auditor`**-a (jak `14B` kod i pisanje nezavisnih `pytest` testova).
  - **`Tehnokutak` (`T4-B`, 15.3 GB VRAM, `https://df-l4-b.ig-systems.rs`, `hugging-quants/Meta-Llama-3.1-8B-Instruct-AWQ-INT4`, `8B`, `--dtype half --enforce-eager --gpu-memory-utilization 0.94 --max-model-len 12288 --tool-call-parser llama3_json`)** → opslužuje **`Verifier`** seat (druga nezavisna familija — Meta Llama 3.1, 100% nativni `tool_calls` za `dfmcp_verify` / `dfmcp_seal` na `3–8s/potez`).

### Lokalni `llm-proxy.mjs` (`http://127.0.0.1:8080/v1`) i zaštita od `usage.py` mina

- **Kompatibilnost sa `Codex` `wire_api="responses"`:** `Codex CLI 0.174.0` za prilagođene provajdere zahteva `wire_api="responses"`. Zato `llm-proxy.mjs` podržava `/v1/responses` (nativno u `vLLM`-u, uz automatsku translaciju `/v1/responses` ↔ `/v1/chat/completions` za API fallback provajdere).
- **Zabrana ručnog diranja tunela tokom zvaničnog run-a:** Konfiguracija `upstreams.json` (primarni Colab URL-ovi + automatski rezervni API endpointi) zaključava se **pre** prvog dispatch-a. Tokom ocenjivanog run-a ne menja se ručno nijedna adresa; ako i primarni tunel i automatski fallback otkažu, run se prekida po unapred definisanom kriterijumu (svaki eventualni infrastrukturni incident loguje se sa vremenom u `logs/` i transparentno navodi u `FACTORY.md`).
- **Identičan Model ID za `harness/usage.py`:** `usage.review()` označava svaki model kog nema u `mandates/<seat>.md` zastavicom `undeclared`. Zato primarni `vLLM` i automatski rezervni API za isti seat **moraju posluživati isti deklarisani model ID** (npr. identičan small open-weight model iz `Model:` linije mandata).
- **Zaštita od `429` pri failoveru:** API fallback koristi **FIFO red (`maxConcurrency = 1`)** + poštovanje `Retry-After` zaglavlja, a svaki poziv, tokeni i eventualni fallback upisuju se u `logs/llm-usage.jsonl` (osnova za `usage.json` i `metrics.json`).
- **Izolacija od lokalnih `~/.claude*` i `~/.codex*` logova (`usage.py`):** Zvanični direktorijum `runs/official-run-N/` kreira skripta neposredno pred početak run-a i **nijedan pomoćni AI agent van BAND Desktop-a nikada ne sme otvoriti tu putanju** da `harness usage` ne bi pomešao tuđe sesije sa seat-ovima. Takođe, `manifest.md` se **nikada ne kopira** u `runs/<id>/result/`.

---

## 3. Tvrda Pravila, `harness` Kapije i Diskvalifikatori

### Obavezne kapije i format predaje

1. **Lokalni BAND Desktop `Codex` seat-ovi (obavezno):** Eksterni remote `@band-ai/sdk` agenti se **ne računaju** u 3+ obavezna seat-a. Sva dodatna deterministička logika ide kroz **MCP server (`dark-factory-mcp`)** prikačen lokalnim `Codex` (`codex-app-server`) seat-ovima.
2. **Struktura predajnog repozitorijuma (`runs/<id>/result/`):**
   - `README.md` — tim, izabrani track i uputstvo za čitanje repozitorijuma.
   - `FACTORY.md` — arhitektura seat-ova, dizajn odluke, troškovi/tokeni iz `usage.json` / `llm-usage.jsonl`, tabela izmerenih `metrics.json` rezultata (Run #1 vs #2 vs #3), preuzeti moduli iz `Agent 2.0` i `Palimpsest` (MIT) i primer stvarnog baga uhvaćenog pre pečaćenja.
   - `mandates/<seat>.md` — **na engleskom jeziku**, po jedan fajl nazvan po imenu seat-a u sobi (`_slug()` u `check.py` ignoriše velika/mala slova i crtice), počinje sa:
     ```text
     Harness: Codex
     Model: <exact-model-id>
     ```
   - `room.json` (ili `room-1.json`..`room-4.json` ako soba udari u limit od 50.000 događaja) — **neizmenjen** fajl skinut preko Band Web konzole (`⋮ → Open in Band → ⋮ → Download → Download full session`). Mora sadržati najmanje 3 seat-a i dvosmernu razmenu `@[[seat_id]]` poruka (`A → @B` i `B → @A`).
   - `usage.json` — izveštaj potrošnje tokena po modelu.
   - `stage-1/` .. `stage-4/` — kompletan samostalan servis po fazi (`Dockerfile`, `RUN.md` i izvorni kod), **bez `.git` podfoldera unutra**, bez symlinkova i bez *overshoot*-a (folder `stage-N/` mora proći testove `1..N`, ali ne sme proći ceo test suite faze `N+1`).
3. **Čista Git istorija bez prekrajanja:**
   - Strogo su zabranjeni `git rebase`, `git commit --amend` i `git squash` nad commit-ovima seat-ova — sudije porede SHA heševe iz `room.json` sa `git log`-om.
   - Pred zvanični run obavezni su: nova čista BAND soba, nov prazan `runs/official-run-N/result/` repo, prazan `MEMORY.md` i **Reset/Unbind** svih `OpenCode` seat-ova u BAND Desktop-u (workaround za Linux reattach bug).
   - Posle prvog dispatch-a: **nulta ljudska intervencija**.
4. **Docker & Mrežna izolacija (`harness/docker_driver.py` + zvanično pravilo 7. dec):**
   - **`docker build` takođe radi bez mreže (`--network=none`)** — sve zavisnosti moraju biti spakovane u `stage-N/` (ili koristiti čist stdlib poput Python 3 `http.server`/`sqlite3` ili Node `node:http` nad keširanom baznom slikom).
   - Runtime (`--mode isolated`) startuje na `--internal` Docker mreži **bez izlaza na internet** (`--cpus 2`, `--memory 2g` ili `3g`, `-e PORT=8080`) i mora vratiti **`GET /health` → `200 {"status": "ok"}`** u roku od 60s.

### Diskvalifikatori (nulta tolerancija)

- **Mandat sa task-specifičnim detaljima:** `harness/vocabulary.py` skenira `mandates/*.md` i obara svaki `/endpoint`, `snake_case` ili `kebab-case` identifikator iz zadatka (čak i opšte poput `not_found`, `malformed_request`, `validation_failed`). Mandati moraju proći „test tuđeg projekta“ i *post-reveal lint* odmah po objavi zadatka (12. dec).
- **Kod pisan samo za javne testove (ili ručno pisan kod).**
- **Video bez snimka BAND Desktop sobe** (direktan upload MP4/WebM ≤ 5 min, < 300 MB).
- **Servis koji ne startuje iz čistog kontejnera (`stage-1/`).**

---

## 4. Arhitektura 4 Seat-a, Fizička Izolacija i `dfmcp_*` Kapije

**Ključno otkriće Day 1 Spike-a (`Band 0.5.2`):**
- `OpenCode v2.4.5` (`--transport opencode`) u `Band 0.5.2` nema ugrađen `jam_send` alat, pokreće shell komande kroz odvojeni `opencode-pty` daemon (`setsid()`) pa `jamd` odbija `band send` greškom *"cannot match to an agent"*, i ne podržava ga `python -m harness usage`.
- Nasuprot tome, **`Codex` (`--transport codex-app-server`, `Codex CLI 0.174.0`)** ugrađuje nativne `jam_send`, `jam_reply_to_message` i `jam_no_reply` alate bez ikakvog shell-a, sprovodi kernel-nivo `--runtime-sandbox` (`read-only` / `workspace-write`), podržava `default_tools_approval_mode="approve"` + `tool_timeout_sec=600` (potvrđeno živim `spike_sleep(12)` testom u sobi `8edb2e5f-b4dc-4b89-bcf3-667c9c8b71ba`), i direktno hrani `python -m harness usage` za `usage.json`. Usmeravanje na lokalni `llm-proxy.mjs` ide preko `-c model_provider="factory"` (`wire_api="responses"`).

| Seat | `cwd` (Radni direktorijum) | Model / GPU | `Codex` sandbox & izolacija | Odgovornost |
| --- | --- | --- | --- | --- |
| **1. `Coordinator`** | `runs/<id>/scratch/seats/coordinator/` | Familija #1 (`L4-A`) | `--runtime-sandbox read-only`, `--runtime-approval never`, `developer_instructions=""` | Vodi faze `1 → 4` strogo redom (otvara `stage-(N+1).md` tek po pečaćenju `stage-N`); priprema faze preko `dfmcp_prepare`; rešava eskalacije posle 3 pada. |
| **2. `Builder`** | `runs/<id>/result/` *(jedini u predajnom Git stablu)* | Familija #1 (`L4-A`) | `--runtime-sandbox workspace-write`, `--runtime-approval never`, `developer_instructions=""` | Implementira kod, `Dockerfile` i `RUN.md` u `stage-N/`; navodi pokrivene klauzule i predaje čist commit SHA preko `dfmcp_commit`. |
| **3. `Spec-Auditor`** | `runs/<id>/scratch/seats/spec-auditor/` | Familija #2 (`L4-B`) | `--runtime-sandbox workspace-write` (ograničen na sopstveni `cwd`), `--runtime-approval never`, `developer_instructions=""` | **Fizički slep** za kod `Builder`-a; pretvara `spec/stage-N.md` u numerisanu listu klauzula i piše *black-box* HTTP + invarijantne concurrency testove (i Playwright UI smoke check za UI faze), pa ih zaključava kroz `dfmcp_register_tests`. |
| **4. `Verifier`** | `runs/<id>/scratch/seats/verifier/` | Familija #2 (`L4-B`) | `--runtime-sandbox read-only`, `--runtime-approval never`, `developer_instructions=""` | Pokreće `dfmcp_verify` nad parom `(commit_sha, spec_tests_sha256)` (Docker `--internal` + javni testovi + slepi testovi + UI smoke), sprovodi **3-strike Anti-Loop**, destiliše greške (≤ 25 linija) i pečati fazu preko `dfmcp_seal`. |

### MCP Pravila (`dark-factory-mcp` sa nekonfliktnim `dfmcp_*` prefiksom)

- **Plitke šeme i `vocabulary.py` bezbednost:** Svi alati koriste unikatni `dfmcp_*` prefiks i najviše 1–3 skalarna argumenta:
  1. `dfmcp_prepare(stage, spec_text?)` — klonira `stage-(N-1)/` u `stage-N/` bez `.git`, kopira `spec/stage-N.md` slepom `Spec-Auditor`-u i `Builder`-u, čuva starije faze. Opcioni `spec_text` nadjačava `--spec-dir` na disku, a kada `--spec-dir` nije konfigurisan na disku, `dfmcp_prepare` deterministički zahteva `spec_text` (`PRECONDITION_FAILED` pre kreiranja worktree-a) kako bi `stage-N-spec.md` uvek bio prisutan na disku u svakoj fazi.
  2. `dfmcp_write_file(stage, path, content)` — atomski upisuje kompletan UTF-8 fajl isključivo unutar role-scoped direktorijuma (`Builder`: `stage-N/`, `Spec-Auditor`: `auditor/stage-N/checks/`), odbija `..` path traversal, apsolutne putanje, `.git` i falsifikovane `stage-N-spec.md` fajlove — eliminiše bash heredoc (`cat <<'EOF'`) i JSON double-escaping greške na malim modelima.
  3. `dfmcp_commit(stage, summary)` — stejdžuje samo `stage-N/`, proverava submission higijenu + *shift-left* ugovor (in-memory Python `compile()` bez `__pycache__`, `import os`, `BaseHTTPRequestHandler` `do_POST` garda, prisustvo `/health` i `PORT` u izvornom kodu pre Docker builda), pravi čist commit bez `rebase`/`amend`/`squash` i vraća `commit_sha` + `next_action`.
  4. `dfmcp_register_tests(stage, clauses_count)` — proverava numerisane klauzule, Python sintaksu (`python3 -B -m py_compile` bez AppImage `PYTHONHOME`), zabranjuje `pytest-asyncio`, `pytest.skip`/`xfail`, `.status`/`page.status` i nedostajući Playwright `expect` import, sprovodi XP *anti-blindness* gardu gustine testova (≥ 2 `def test_`, ≥ 3 `assert`, `BASE_URL`), i zaključava `spec_tests_sha256` (+ vraća `builder_commit_sha` ako je `Builder` već komitovao).
  5. `dfmcp_verify(stage, commit_sha)` — **odbija rad (`WAIT_FOR_AUDITOR`) ako `spec_tests_sha256` ne postoji ili ima 0 testova**; kešira i već prolazne (`cached: true`) i pale presude (`ALREADY_FAILED` / `STALE_COMMIT`), zaključava `stage-N-state.json` fajl-lockom (`withStageStateLock`), izvršava izolovani Docker `--internal` `/health` + javne testove `1..N` + slepe `Spec-Auditor` testove (+ UI smoke check) i zapisuje ishod za tačan par `(commit_sha, spec_tests_sha256)` + `next_action`.
  6. `dfmcp_seal(stage, commit_sha, spec_tests_sha256)` — idempotentno vraća `already_sealed: true` ako je faza već zapečaćena, vraća strukturiran `SEAL_HYGIENE_FAILED` ka `Builder`-u umesto neuhvaćenog izuzetka, pečati fazu na `main` (`merge --no-ff` + `stage-N-green` tag), upisuje `sealed` u zaključani `stage-N-state.json` i u `MEMORY.md` **isključivo ako tačan par `(commit_sha, spec_tests_sha256)` ima zeleni `verify` zapis**, i vraća eksplicitan `next_action` ka `Coordinator`-u (bez `Stage 5` na fazi 4).
- **Timeout i auto-approval zaštita:** Svaki `Codex` seat dobija `mcp_servers.factory={..., startup_timeout_sec=30, tool_timeout_sec=600, default_tools_approval_mode="approve"}` kako bi MCP alati radili autonomno pod `--runtime-approval never` do 10 minuta bez 5s prekida.
- **`[RT-12]` Izolovani `CODEX_HOME` i `namespace` MCP prevod (`Codex CLI 0.174.0`):**
  1. Seat-ovi koriste izolovani `CODEX_HOME=~/.codex-dark-factory` (koji `harness/usage.py` dalje automatski pronalazi preko `~/.codex*` globa) sa eksplicitnim `[projects."<dir>"] trust_level = "trusted"`, kako globalne desktop veštine (~3k tokena) i globalna korisnička uputstva (`agents_gpt.md`) ne bi trošili kontekst malih modela niti potiskivali generičke mandate.
  2. `Codex CLI 0.174.0` pakuje MCP alate unutar `type: "namespace"` objekata (`mcp__factory`), očekuje `namespace` polje u `function_call` SSE događajima i vraća MCP izlaze kao niz `input_text` delova; `llm-proxy.mjs` automatski prevodi ovaj format (`___` separator) i opciono izbacuje ugrađeni `multi_agent_v1` namespace (`excludeToolNamespaces`).

---

## 5. Mapa Direktorijuma (`/home/gru/Projects/Dark-Factory`)

```text
Dark-Factory/
  manifest.md               # Ovaj operativni plan i čekliste (u git-u; ne kopira se u result/)
  .gitignore                # Isključuje bin/*.AppImage, arena/, runs/, logs/, tajne
  bin/                      # jam-amd64.AppImage (gitignored)
  scripts/
    start-band-desktop.sh     # Pokreće BAND Desktop uz WEBKIT_DISABLE_DMABUF_RENDERER=1
    setup-codex-home.sh       # Izolovani CODEX_HOME (proxy ili ChatGPT subscription mod)
    codex-df-seat.sh          # Proxy wrapper za DeepSeek seat-ove
    codex-df-chatgpt-seat.sh  # Wrapper za OpenAI ChatGPT subscription seat (Spec-Auditor)
    setup-agy-home.sh         # Izolovani ~/.gemini-df-builder (factory MCP + GEMINI.md mandat)
    agy-df-builder.sh         # Antigravity ACP wrapper za Builder seat
    reset-live-room.sh        # Reset runs/ad-hoc-live + sinhronizacija sva 4 BAND seat-a
    launch-factory-run.sh     # Pokretač izolovanih run-ova (--preset 3-frontier|proxy-only, --prepare-only)
    judge-verify.sh           # Jednokomandna "Judge Simulation" provera iz čistog klona
    ensure-services.sh        # Idempotentni podizač/provera llm-proxy, BAND Desktop-a i Docker-a
  factory/
    ARCHITECTURE.md         # Detaljna specifikacija FSM-a, MCP ugovora, RBAC-a, watchdog-a, replay-a i dashboard-a
    package.json            # Node ESM (>=22), 0 spoljnih zavisnosti za jezgro (test, proxy, replay, dashboard, metrics)
    spike/                  # Day 1 spike-mcp.mjs za testiranje timeouta i alata
    src/                    # llm-proxy, stage-state-machine, stage-workspace, docker-offline-gate, event-log, event-replay, dashboard, attest-runner, log-distiller, memory-channel, metrics-collector, dark-factory-mcp
    tests/                  # node --test jedinice, fault-injection (20 scenarija), 4-stage integracioni, stres i perzistencioni testovi
    mandates/               # Master generički mandati na engleskom (coordinator, builder, spec-auditor, verifier)
  colab/                    # Dual-L4 vLLM + cloudflared + Google Drive keš + runtime.unassign()
  arena/                    # Klonirani band-ai/tlv-buildathon-2026 + .venv (gitignored)
  runs/                     # runs/<id>/result/ i runs/<id>/scratch/ (checks/, MEMORY.md, metrics.json) (gitignored)
  logs/                     # cu-ledger.md, llm-usage.jsonl i dijagnostika (gitignored)
```

---

## 6. Detaljan Plan po Danima (6. – 21. decembar 2026)

### FAZA I — Postavljanje temelja, P0 motor i rani vertikalni isečak (`~5 CU` Nalog #1)

#### Dan 1 — Nedelja, 6. decembar: BAND Desktop Spike (`Codex`) i Zvanični Poligon (`0 CU`)
- [x] Kreiranje strukture `/home/gru/Projects/Dark-Factory`, `manifest.md` i `.gitignore`
- [x] Preuzimanje `jam-amd64.AppImage` i `scripts/start-band-desktop.sh` (`WEBKIT_DISABLE_DMABUF_RENDERER=1`)
- [x] Kloniranje `band-ai/tlv-buildathon-2026` u `arena/`, podešavanje `.venv` + Chromium + provera `harness check` i `harness run --track toy --stage 1 --mode isolated` (`2/8` na scaffold-u)
- [x] Izrada i unit testiranje `factory/spike/spike-mcp.mjs` + provera `codex app-server --print-startup-config` sa `wire_api="responses"` i `mcp_servers.factory`
- [x] Živi end-to-end test u BAND Desktop `v0.5.2` sobi `Dark Factory — Day 1 Spike` (`8edb2e5f-b4dc-4b89-bcf3-667c9c8b71ba`): prikačen `manifest.md`, prelazak na `codex-app-server`, dvosmerna razmena preko `jam_send`, odvojeni `cwd`-ovi (`spike_ping`) i potvrđen `spike_sleep(12)` bez 5s timeouta uz `default_tools_approval_mode="approve"`
- [x] Kreiranje `logs/cu-ledger.md` i praćenje Discord kanala (pitanja je već postavila zajednica, čekamo zvanične odgovore bez dupliranja)

#### Dan 2 — Ponedeljak, 7. decembar: `P0` Osnovni Moduli + Prva Colab Tunel Proba (`~2 CU` Nalog #1)
- [x] **[P0]** `factory/src/stage-workspace.mjs`: bezbedno kopiranje `stage-(N-1)/` → `stage-N/`, uklanjanje `.git`, zaštita starijih faza (`0o555`/`mode & 0o555` uz očuvanje `+x` bita bez `git diff` šuma), čist commit bez `rebase`/`amend`/`squash`, strogo razdvajanje `result/` i `scratch/` + 4/4 unit testa
- [x] **[P0]** `factory/src/docker-offline-gate.mjs`: `Dockerfile`/`RUN.md` provera, `docker build`, start na `--internal` mreži (`--cpus 2 --memory 3g -e PORT=8080`), `GET /health` check (≤ 60s), provera odsustva interneta, kumulativni testovi `1..N` + garantovan cleanup + 4/4 integraciona testa (uključujući zvanični `harness run --track toy --stage 1 --mode isolated`)
- [x] **[P0]** `factory/src/llm-proxy.mjs` v1 (`127.0.0.1:8080/v1`): `/v1/responses` + `/v1/chat/completions` podrška za `Codex` `wire_api="responses"` uključujući `type: "namespace"` MCP prevod i `multi_agent_v1` filtriranje, hot-reload `upstreams.json`, failover + retry, beleženje u `logs/llm-usage.jsonl` + generator `usage.json` + 3/3 testa (uključujući živi `Codex CLI 0.174.0` + `spike-mcp.mjs` E2E krug)
- [x] Pripremljen gotov notebook `colab/dark_factory_vllm.ipynb` (Google Drive keš, `vLLM` tool-calling, `cloudflared`, `runtime.unassign()` osigurač) i `factory/upstreams.example.json`
- [x] **[RT-02]** Živa proba tunela na Colab Nalogu #1 (`authuser=3`, `colab-a` MCP, `~16 min` T4 ≈ `~0.5 CU`, ugašeno preko `runtime.unassign()`, upisano u `logs/cu-ledger.md`): uspešan end-to-end poziv `Codex CLI 0.174.0 → llm-proxy.mjs → Colab vLLM (qwen2.5-coder-7b)` (`RT02_COLAB_LIVE_OK`, `6793 in / 9 out`). **Uhvaćena 2 ključna nalaza pre Dana 3:** (1) anonimni `trycloudflare.com` quick-tunnel vraća `429 [10000]` sa Colab IP opsega → za žive run-ove koristimo `localhost.run` SSH tunel ili besplatni **Cloudflare Named Tunnel** (`cloudflared tunnel run --token` iz Colab Secrets), (2) `Qwen2.5-Coder-7B-Instruct-AWQ` podrazumevani chat template ispisuje `<tools>` umesto Hermes `<tool_call>` → za Dan 3+ obavezno model sa nativnim tool-calling template-om (ili eksplicitan `--chat-template` za `hermes`).

#### Dan 3 — Utorak, 8. decembar: `P0` `dark-factory-mcp` + Rani Vertikalni Isečak u BAND Sobi (`~3 CU` Nalog #1)
- [x] **[P0]** `factory/src/log-distiller.mjs` v1 (poslednjih ≤ 25 linija pada) + `factory/src/dark-factory-mcp.mjs` (`dfmcp_prepare`, `dfmcp_commit`, `dfmcp_register_tests`, `dfmcp_verify` sa `PRECONDITION_FAILED` bez registrovanih auditor testova, `dfmcp_seal` nad tačnim parom `(commit_sha, spec_tests_sha256)`) + unit/integracioni testovi (`20/20` prolaza u `npm test`), ažuriran `colab/dark_factory_vllm.ipynb` za `[RT-02]` (`localhost_run`/`cloudflare_named` + stroga `tool_calls` provera) i dodat `scripts/setup-codex-home.sh` za `[RT-12]`
- [x] **[RT-03 Vertikalni isečak]** Autonomni prolaz **Stage 1 zadatka `toy`** u BAND sobi iz 1 početne poruke sa 4 seat-a i Dual-T4 two-family kombinacijom (**`Cortex`** `Qwen/Qwen3-14B-AWQ` + **`Tehnokutak`** `Meta-Llama-3.1-8B-Instruct-AWQ-INT4`) — *dokazano uživo 8. decembra: ceo autonomni self-healing krug prošao bez ljudske intervencije (`Coordinator` → `dfmcp_prepare(1)` → `Spec-Auditor` sinhroni `httpx.Client` testovi + `dfmcp_register_tests` → `Builder` offline `server.py`/`Dockerfile`/`RUN.md` + `dfmcp_commit` → `Verifier` offline Docker build + `dfmcp_verify`, uhvatio `NameError: os`, vratio 4-linijski traceback → `Builder` sam popravio, kontejner se podigao offline za `778 ms` i prošao `/health`). Ugrađene sve 8 produkcionih zaštita za večerašnji 4/4 run: (1) strippovanje Band `[INCOMING BAND MESSAGE]` `jam_no_reply` boilerplate-a, (2) očuvanje `## Operating Rules` u `compactBandDeveloperPrompt`, (3) zabrana preranog `@mention`-a Verifier-a u kickoff-u + `WAIT_FOR_BUILDER` guard, (4) opcioni `spec_tests_sha256` u `dfmcp_verify`, (5) tačni `@owner/name` handle-ovi u `jam_send`, (6) deterministička zabrana `pytest-asyncio` u `dfmcp_register_tests`, (7) instant `ALREADY_FAILED` keš za ponovljeni `dfmcp_verify` nad istim padajućim parom, (8) **automatski sliding-window context compactor** (`maxContextTokens: 8200`) u `llm-proxy.mjs` koji sprečava `12288` context overflow kroz sve 4 faze.*

---

### FAZA II — P1/P2 Poliranje, 4/4 `toy`, Soak Test i Stres-Test (`~25 CU` → ~85/85 CU pred 14. dec)

#### Dan 4 — Sreda, 9. decembar: `P1/P2` Moduli, Engleski Mandati i Odluka o Modelu (`0–5 CU`)
- [x] **[P1/P2]** `factory/src/attest-runner.mjs` (detached worktree nad `commit_sha`, `string[]` argv, bez SHA-256 poređenja stdout-a), FIFO `maxConcurrency = 1` + `Retry-After` + `upstreams.example.json` u `llm-proxy.mjs`, atomski `factory/src/memory-channel.mjs` (`tmp + renameSync`) i `factory/src/metrics-collector.mjs` (`metrics.json` kolektor) + unit testovi
- [x] Pisanje engleskih generičkih mandata (`factory/mandates/coordinator.md`, `builder.md`, `spec-auditor.md`, `verifier.md`) sa `Harness: Codex`, `Model:`, `dfmcp_*`, invarijantnim concurrency i UI pravilima i `jam_no_reply` disciplinom
- [x] Lint mandata protiv svih `vocabulary.py` rečnika (`toy` i `dispatch`, **0 prekršaja** kroz `factory/tests/mandates-lint.test.mjs`) *(izbor tačnog plafona modela ostaje otvoren dok ne stigne odgovor organizatora sa Discorda ili do 9. decembra)*

#### Dan 5 — Četvrtak, 10. decembar: Kompletan 4/4 `toy` Run + 60-min Soak Test (`~10 CU` Nalog #1)
- [x] **[XP Shift-Left Hardening (`0 CU`)]** Ugrađene 3 determinističke XP zaštite: (1) *anti-blindness* gustina testova u `dfmcp_register_tests` (≥ 2 `def test_`, ≥ 3 `assert`, obavezan `BASE_URL`), (2) *shift-left* provera `/health` i `PORT` ugovora u `validateSubmissionHygiene` (`dfmcp_commit`, 1 ms povratna informacija pre Docker builda, uz popravljen `import json, os` regex), (3) *Simple Design / YAGNI* pravilo za `stage > 1` u `factory/mandates/builder.md` — `33/33` testova zeleno, `0` `vocabulary.py` prekršaja.
- [x] **[PROVERENO 10. DECEMBRA — `4/4 × 100%` AUTONOMNO, `0 CU`!]** Potpuno autonomni 4/4 run na `toy` zadatku iz jedne početne poruke (`runs/toy-4of4-green/`, 2 nezavisne open-weight familije preko 2 API provajdera bez Colab CU potrošnje: **`DeepSeek API` `deepseek-flash`** za `Coordinator`/`Builder` + **`NVIDIA NIM` `nvidia/nemotron-3.5-lightning-30b-a3b`** (`30B ≤ 32B`, `$0`) za `Spec-Auditor`/`Verifier`, za ukupno **25 min**, 0 ljudskih intervencija): zapečaćena sva 4 taga (`stage-1-green` `a4b8745`, `stage-2-green` `8daabbe`, `stage-3-green` `72e0b9b`, `stage-4-green` `0c516b2`) i potvrđen zvanični **`harness run --track toy --all --mode isolated`** → **`stage-1..4: 100% of its suites`, `highest contiguous stage: 4`, `0` overshoot**. *(Ispravka forenzike: iako je ranije smatrano da je Stage 2 `e4c5367` bio potvrđen auditor catch async race-a i da je run imao 12 auditor catch-eva, `stage-*-state.json` i ispravljeni `metrics-collector.mjs` pokazuju `auditorCatches: 0`, `testDefectFailures: 7`, `ambiguousSuiteFailures: 5` — sam `e4c5367` je pao protiv `20dc4d38` i prošao tek posle prepisivanja testova na `d10ef362`, pa `toy-4of4-green` ne navoditi kao primer bagova servisa u Dan 14 `FACTORY.md`.)* *(Colab saldo sačuvan netaknut: `Cortex ~82.5 CU`, `Tehnokutak ~83.1 CU`, ukupno `~165.6 CU`.)*
- [x] **[RT-10] 60-minutni *soak test* (`scripts/record-run.sh` pod `systemd-inhibit`, 12. dec 02:24–03:24 UTC):** `121` JSONL uzorak (`0..3600s`) — `memUsedMb: 8,177–8,735` (prosek `8,324 MB`, `memAvailMb ≥ 6,655 MB`, `0` memory leak), `swapUsedMb: 2,566–2,625 MB`, `diskFreeMb` delta `154 MB`; `logs/soak-rt10-20261212.mp4` (`121 MB`, `h264_vaapi` `1920x1080` ~30 fps, `ffprobe` `3594.00s`, `0` grešaka), BAND Desktop + proxy aktivni, sva 4 seat-a ostala `Connected running=true`.

#### Dan 6 — Petak, 11. decembar: Izolacija Chat Zadataka, Auditor Upgrade, Soak Test & Zamrzavanje Mandata
- [x] **[Anti-Leakage & Ad-Hoc Izolacija (`0 CU`)]** Ugrađeni: (1) `dfmcp_prepare({ stage, spec_text })` za čisto pokretanje proizvoljnog chat zadatka bez mešanja projekata, (2) `scripts/reset-live-room.sh` (briše stare sobe/kontejnere, resetuje `runs/ad-hoc-live`, restartuje `df-llm-proxy.service` + `band-desktop-df.service` i sinhronizuje 4 seat-a), (3) `stripThinkTags` zakrpa za nezatvorene `<think>` blokove u `llm-proxy.mjs` (sprečava curenje razmišljanja u glavni BAND chat), (4) `py_compile`, zabrana `pytest.skip`/`xfail` i Playwright `expect` import garda u `dfmcp_register_tests` (`6e8eaf1`), (5) stroga zabrana čitanja `scratch/checks`/`scratch/auditor` u `builder.md` i zabrana savijanja koda prema pogrešnom testu.
- [x] **[Colab `+100 CU` nadogradnja & Auditor forenzika]** Uplaćeno `+100 CU` na Colab (otključani **`L4`**, **`A100`**, **`G4`** GPU + TPU; ukupan fond **`~265.6 CU`**). Live test `runs/ad-hoc-live` zapečatio `stage-1-green` na novom ad-hoc zadatku i empirijski dokazao da `nemotron-30b` (`lightning`) u `Spec-Auditor` ulozi pravi sistematske `pytest`/Playwright greške (`assert_locator`, `requests`, `page.goto("/")`, `is_visible()` na praznom `<ul>`) → spreman upgrade `Spec-Auditor`-a (`mistral-large-4`, `kimi-k3.1-pro` ili `Qwen3-32B-AWQ` / `Qwen2.5-Coder-32B-AWQ` na Colab `L4`/`A100`).
- [x] **3-Frontier multi-harness arhitektura (`Codex`/DeepSeek + `Antigravity`/Gemini 4 Hydrogen High + `Codex`/GPT-6.2 Sol High):** implementirani `scripts/setup-agy-home.sh`, `scripts/agy-df-builder.sh`, `scripts/codex-df-chatgpt-seat.sh`, `--auth-mode subscription` u `scripts/setup-codex-home.sh`, `--preset 3-frontier` u `scripts/launch-factory-run.sh` i sinhronizovan `scripts/reset-live-room.sh`; uživo potvrđena sva 4 seat-a (`df14-coordinator`, `df14-builder` sa `GEMINI.md` mandatom + `factory` MCP-om bez ličnih MCP-ova, `df14-spec-auditor` direktno na OpenAI pretplatu bez proxy-ja, `spike-verifier` sa `deepseek-flash-verifier`).
- [x] **[PROVERENO 11. DECEMBRA UVEČE — `4/4` IZ PRVOG POKUŠAJA ZA ~11 MINUTA, `0` RETRY-JEVA, `98` SLEPIH TESTOVA!]** Prvi kompletan 3-Frontier end-to-end run u živoj BAND sobi `e4d93112-8bfc-45b2-ab5a-deec50f34c70` (arhiviran u `runs/3frontier-4of4-green/`, `20:20`–`20:31 UTC`, `0 CU`, `0` ljudskih intervencija): zapečaćene sve 4 faze iz prvog commita (`stage-1-green` `6427ea7` / `12` testova, `stage-2-green` `3fd268b` / `17` UI+API testova, `stage-3-green` `40f8cff` / `29` concurrency `Barrier` testova, `stage-4-green` `0957bd5` / `40` audit+report testova — ukupno **`98` kumulativnih `pytest` testova**, `75.8 KB` test koda od `gpt-6.2-sol High` protiv `33.5 KB` stdlib servisa od `Gemini 4 Hydrogen High`, `/health` za `857–874 ms`, `PRECONDITION_FAILED` kapija u Stage 4 ispravno sačekala Auditora pre pečaćenja). Forenzički zatvorena i 3 sitna detalja u `dark-factory-mcp.mjs`: obavezan `spec_text` u `dfmcp_prepare` kada `--spec-dir` nije zadat na disku, `WAIT_FOR_AUDITOR` poruka u `dfmcp_verify`, i precizan `next_action` u `dfmcp_seal` na Stage 4 (bez `Stage 5` poruke).
- [x] **Red Team P0/P1/P2 Hardening (`41/41` testova zeleno, `0` `vocabulary.py` prekršaja):** zatvoreno svih 9 rupa iz forenzičkog pregleda: (1) `result/.git/hooks/pre-commit` blokira direktan `git commit` van `dfmcp_commit`, (2) fizička slepoća zaključana na OS/konfig nivou (`--disable-shell` `shell_tool = false` za `Spec-Auditor`, `--sandbox` + `allowNonWorkspaceAccess: false` + uklonjen `RESULT_DIR` iz `Builder` workspace-a), (3) `acpContextUsage` u `metrics-collector.mjs` za ACP potrošnju konteksta, (4) `withStageStateLock` protiv trke 4 MCP procesa + idempotentni `dfmcp_verify` (`cached: true`) i `dfmcp_seal` (`already_sealed: true` + `SEAL_HYGIENE_FAILED`), (5) proširene ekstenzije i extensionless `#!` skripte u `validateSubmissionHygiene`, (6) `unset PYTHONHOME PYTHONPATH LD_LIBRARY_PATH` u svim wrapperima, (7) ojačani mandati (zabrana duplog `@` taga iz `Builder`-a, zabrana diktiranja `HTMLParser`-a iz `Coordinator`-a, podskup provere JSON polja u `Spec-Auditor`-u i obavezni `@Verifier` ack na završetku za `check.py` Gate 2), i (8) zakrpa mrtve tačke u `verifier.md` (obavezan re-verify istog `commit_sha` čim stigne **nov** `spec_tests_sha256`) + automatsko čišćenje zastarelog `stage-N-state.json` i `checks/stage-N/` u `dfmcp_prepare`.
- [x] **[RT-10] 60-minutni *soak test* završen (`121` uzorak, `121 MB` H.264 1080p MP4):** detalji izmereni iznad (`memAvailMb ≥ 6,655 MB`, `diskFreeMb` delta `154 MB`, svi servisi i sva 4 BAND seat-a ostala `Connected running=true`).
- [x] **`harness check` & `harness usage` nad realnim BAND Web eksportima (`room.json` + `usage.json`, `0` grešaka):** `runs/toy-4of4-green` + `Dark-Factory-toy-4-4-GREEN-DeepSeek-Nemotron-30B.json` (`9` sesija, `usage.review` `'model_flags': ''`) i `runs/3frontier-4of4-green` + `leager.json` (`518` poruka, `scope: full`) prošli **`harness check --track toy`** sa izlaznim kodom **`0`** (*"ok — gates 1, 2 and the mandate part of gate 4 pass"*).
- [x] **Finalno celokupno zatezanje sistema, `metrics-collector.mjs` fix, `judge-verify.sh`, `ensure-services.sh` i kvalitet koda (`43/43` testova, `0` prekršaja):**
  - Popravljen `factory/src/metrics-collector.mjs` (podrška za stvarnu `snake_case` šemu iz `dark-factory-mcp.mjs`, `MEMORY.md` fallback za istorijske run-ove i direktan CLI režim); izmereno na `runs/3frontier-4of4-green` (`stagesPassed: 4`, klauzule `10/16/32/48`, `acpContextUsage` `135,200 / 1,048,576`) i `runs/toy-4of4-green` (`stagesPassed: 4`, `12` palih `verify` pokušaja — naknadno u v2.1 razdvojeno na `auditorCatches: 0`, `testDefectFailures: 7`, `ambiguousSuiteFailures: 5`, `totalEscalations3Strike: 3`).
  - Dodat `--prepare-only` i čist prazan `--spec-dir ""` / `--track ""` u `scripts/launch-factory-run.sh`, kreiran `scripts/judge-verify.sh` (čist klon u `/tmp`, higijena, `harness check`, `usage.review()`, `metrics.json`, `docker build --network=none --no-cache`, `harness run --all --mode isolated` — potvrđen **`JUDGE_VERIFY_OK`** nad `runs/toy-4of4-green` i `runs/3frontier-4of4-green`) i `scripts/ensure-services.sh` (oporavak posle restarta), ažuriran `factory/upstreams.example.json` (bez tajni) i usklađena `WAIT_FOR_AUDITOR` poruka u `dark-factory-mcp.mjs`.
  - Unapređen kvalitet koda u `factory/mandates/builder.md` (`0` `vocabulary.py` prekršaja: `EXPOSE 8080`, modularna podela fajlova kada faza poraste umesto monolita, bezbedan DOM bez `innerHTML` + `AbortController`/request-seq garda za `fetch`).
  - Svučene bazne slike `python:3.12-alpine` (`75.5 MB`) i `python:3.12-slim` (`178 MB`) i uklonjene stare testne `df-stage/*` slike.
- [x] **Drugi 3-Frontier `4/4` modularni ledger run — „Šta je puklo“ postmortem & `docker-offline-gate.mjs` zaštita (`runs/3frontier-modular-4of4-green/`, komit `aeaadd9`, `44/44` testova):**
  - Sobom `c2f0587e-915b-4063-a3bb-5415e0ab6eb9` potvrđeno je modularno cepanje koda (Stage 4 podeljen u `server.py`, `store.py`, `static/{index.html,app.js,styles.css}` bez `innerHTML`, sa `++refreshSeq` + `AbortController` i `EXPOSE 8080`). U Stage 2 jedini pad (`3e6a6e0::d5d59692 → 3e6a6e0::16b2d61e`) bio je **defekt testa** (`testDefectFailures: 1`, `auditorCatches: 0`), ne bag servisa.
  - **Šta je puklo u Stage 4 (2×600s timeout + pogrešna prva dijagnoza):** dva timeout-a od `600 s` pojela su **20 od ~50 minuta** run-a. Kako je v1 `dfmcp_verify` bio nestriming, Coordinator je najpre pogrešno optužio nepostojeće `SIGKILL` čekanje u `test_stage_4.py`, što je izazvalo drugi bačeni 600s pokušaj (uz 2 ostavljena Docker kontejnera siročeta). Pravi uzrok bio je podrazumevani SQLite `journal_mode=DELETE` + `synchronous=EXTRA` na host `btrfs` fajlsistemu (`~51.94 ms/commit`, ~1.039 s za 20k upisa). `Builder` je u `eaa48b7` prešao na `WAL + synchronous=NORMAL + busy_timeout=5000` + `request_queue_size=128`, spuštajući svih `97` kumulativnih testova na `62.8 s` (~**21×** ubrzanje; zabeleženi pad `b6cfc6a::a8fc04c6` klasifikovan kao `ambiguousSuiteFailures: 1` jer su pre prolaza menjani i kod i testovi).
  - **Sistemske popravke fabrike:** `aeaadd9` (imenovanje/labeliranje `df-run-*`/`df-probe-*` kontejnera i prisilno čišćenje u `finally` / na `SIGINT`/`SIGTERM`/`SIGHUP`), `9acf6bf` (FSM v2 + phase watchdog + streaming heartbeat + `RECOVERY`), `468d265` / `00456cc` / `7eb9002` (revizione i granične zaštite) i v2.1 (`spec-manifest.mjs`, `AUDITOR_GATE_CONTRACT`, `metrics-collector.mjs`).
- [x] **Kompletna P0–P3 nadogradnja pouzdanosti, oporavka i opservabilnosti (komit `9acf6bf`, `56/56` testova):**
  - **P0 (FSM, idempotentnost & integritet dokaza):** dodat čist deterministički FSM [`stage-state-machine.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/stage-state-machine.mjs) (`PREPARED → COLLECTING → READY → VERIFYING → NEEDS_FIX / RECOVERY / VERIFIED → SEALING → SEALED`); `dfmcp_prepare` idempotentno nastavlja postojeći workspace i odbija konfliktne specifikacije sa `SPEC_CONFLICT`; nepromenljivi read-only test snapshotovi + obavezni kumulativni testovi `1..N`; odbijanje `STALE_RESULT` ako stignu novi commit ili testovi tokom verifikacije; revalidacija kompletnog `binding_digest` pre pečaćenja; oporavljiv `sealStageToMain` bez `git tag -f`.
  - **P1 (Oporavak konteksta & watchdog):** dodati `dfmcp_status` (role-scoped pregled stanja i `next_action`) i `dfmcp_read_spec` (UTF-8 paginacija sa `spec_sha256`); fail-closed RBAC za nepoznate uloge i `DF_STRICT_ROLES=1`; `features.shell_tool=false` za `coordinator`/`spec-auditor`/`verifier` u [`codex-df-seat.sh`](file:///home/gru/Projects/Dark-Factory/scripts/codex-df-seat.sh) i [`codex-df-chatgpt-seat.sh`](file:///home/gru/Projects/Dark-Factory/scripts/codex-df-chatgpt-seat.sh); konfigurabilni vremenski budžeti i heartbeat praćenje u [`docker-offline-gate.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/docker-offline-gate.mjs) sa odvajanjem `TIMEOUT`/`INFRASTRUCTURE_ERROR` (`RECOVERY`) od `TEST_FAILURE`.
  - **P2 (Event sourcing, deterministički replay & dijagnostika):** append-only [`event-log.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/event-log.mjs) (`scratch/events.jsonl`), CLI [`event-replay.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/event-replay.mjs) (`--strict --compare-state`), i automatska klasifikacija padova sa čišćenjem tajni u [`log-distiller.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/log-distiller.mjs) (`diagnoseFailure`, `sanitizeSecrets`, ≤ 25 linija).
  - **P3 (Napredne metrike, dashboard & stres testovi):** proširen [`metrics-collector.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/metrics-collector.mjs), dodat read-only [`dashboard.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/dashboard.mjs) (`--watch`), pokriveno svih 20 fault-injection scenarija, pun 4-fazni integracioni test, paralelni stres test i sintetički Docker `/data` `SIGKILL` self-test fabrike (`docker-offline-gate.mjs` u internom režimu radi u jednoj instanci bez restarta/`SIGKILL`-a između suite-ova, dok `official` režim koristi [`harness/control.py`](file:///home/gru/Projects/Dark-Factory/arena/tlv-buildathon-2026/harness/control.py) sa `--signal KILL` za `KILLED` track-ove).
- [x] **6 P0/P1 zakrpa iz eksterne revizije + živa BAND `--strict-roles` potvrda (`468d265`, `69/69` testova, netaknut `mandates-frozen-pre-reveal` @ `80c89df`):**
  - Popravljeno usklađivanje `--track`/`--spec-dir` uz `SPEC_TRACK_MISMATCH` pre BAND-a i `JUDGE_VERIFY_INCOMPLETE` u [`judge-verify.sh`](file:///home/gru/Projects/Dark-Factory/scripts/judge-verify.sh); zaključavanje `SEALING_IN_PROGRESS` / `DIRTY_WORKTREE` / `BASE_COMMIT_DRIFT` i provera stabla pri oporavku; izolacija v1 → v2 migracije od lažnog `official` PASS-a; ispravan `dfmcp_status({})` preko `max_stages` i idempotentni `prepare` na `SEALED` fazi; tačni 3-strike brojači, `ENOENT → INFRASTRUCTURE_ERROR`, `VERIFYING → RECOVERY` oporavak, fazno zaključan `dfmcp_read_spec` i `--strict-roles` svuda; potvrđeno kroz `13/13` [`review-regressions.test.mjs`](file:///home/gru/Projects/Dark-Factory/factory/tests/review-regressions.test.mjs), `69/69` ceo suite, stvarnu `toy` Stage 1 Docker probu i živi BAND smoke test (`stage-1-green`).
- [x] **Granične zaštite (`boundary:` testovi), `OFFICIAL_SPEC_MISSING` & Ticket Drop (`LASTROW`) `4/4` živi BAND run (`00456cc`, `7eb9002`, `72/72` testova):**
  - `dfmcp_prepare` u `official` režimu odbija drugačiju prvu inline specifikaciju (`SPEC_CONFLICT`) i vraća `OFFICIAL_SPEC_MISSING` kad nedostaju izvori na disku, a `handleToolCall` odbija `stage > max_stages` (`STAGE_OUT_OF_RANGE`, `3/3` `^boundary:` testova).
  - Živi `4/4` BAND run (`runs/3frontier-v2-ticketdrop-4of4-green/`, `27m 3s`, `116` testova, `31/31` replay, `testDefectFailures: 1` u Stage 1 na isti commit `ed0b244`, `auditorCatches: 0`) pokazao je da su Stage 1–2 pratili originalni prompt, dok su Stage 3–4 skliznuli na izmenjene tekstove (`HISTORY AND EXTENSION`, `WEB UI`) jer ad-hoc chat nije imao unapred zaključan manifest.
- [x] **Manifest zaključavanje (`spec-manifest.mjs`), `AUDITOR_GATE_CONTRACT`, `official` `SPEC_CONFLICT` UX & tačna atribucija u `metrics-collector.mjs` (lokalne v2.1 izmene iznad `7eb9002`, **`78/78` testova**):**
  - [`spec-manifest.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/spec-manifest.mjs) zaključava `scratch/specs/manifest.json` (`0o444`) pre prve faze iz [`launch-factory-run.sh`](file:///home/gru/Projects/Dark-Factory/scripts/launch-factory-run.sh) (oba preseta, `SPEC_SOURCE_MISSING` pre otvaranja sobe; ad-hoc zahteva `--allow-inline-spec`), a [`dark-factory-mcp.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/dark-factory-mcp.mjs) proverava manifest kroz `prepare`, `read_spec`, `register_tests`, `verify` i `seal`.
  - Izložen generički **`AUDITOR_GATE_CONTRACT`** (`single_shared_container_no_restart`) kroz `dfmcp_prepare`, `dfmcp_status` (`spec-auditor`) i `dfmcp_read_spec` (`spec-auditor`) bez diranja zamrznutih mandata (`80c89df`).
  - Smanjeno `SPEC_CONFLICT` trenje u `official`/manifest režimu: tolerancija `CRLF`/rubnih razmaka uz čuvanje kanonskog SHA-256, `next_action` recovery bez `spec_text` i `spec_locked: true` u `dfmcp_status`; `metrics-collector.mjs` sada razdvaja `auditorCatches`, `testDefectFailures` i `ambiguousSuiteFailures`.
- [x] **Uspešan v2.1 manifest-zaključan `4/4` živi BAND stres-test na „ChronoQueue“ zadatku ([`runs/chronoqueue-manifest-20261212-205455`](file:///home/gru/Projects/Dark-Factory/runs/chronoqueue-manifest-20261212-205455)):**
  - **Rezultati u fabrici (`14m 05s` / `844,543 ms`):** zapečaćene sve 4 faze (`stage-1-green` `869afcd`, `stage-2-green` `0a203b7`, `stage-3-green` `429f9ab`, `stage-4-green` `da6f1db`), `MANIFEST_MATCH` **`4/4`** (`0` drifta naspram ranijeg ad-hoc runa bez manifesta koji je stao na `2/4`), **`event-replay.mjs --strict --compare-state` `31/31`** (`0` corrupted, `0` duplicates), `metrics-collector.mjs`: `actualVerificationAttempts: 5`, `auditorCatches: 0`, `testDefectFailures: 1` (Stage 1 na isti commit `cc52ea8`), `ambiguousSuiteFailures: 0`, `timeouts: 0`, `infrastructureErrors: 0`, `invalidatedProofs: 0`; **Stage 2/3/4 1st-try PASS**, Stage 4 verifikacija `33.2 s`.
  - **Nezavisna eksterna crna-kutija / `SIGKILL` provera nad `stage-4/` (`10/10` PASS, ocena `9.6/10`):** offline build `2.0 s`, 50-thread SQLite `claim` (`WAL + synchronous=NORMAL + BEGIN IMMEDIATE`), `Idempotency-Key`, virtuelni sat/DLQ/monotoni `fencing_token`, Web UI `0` `innerHTML` + `++refreshSeq`, `depends_on` DAG, SHA-256 `/audit` lanac, `btrfs` `200` upisa za `0.25 s` (`1.25 ms/tx`, **41×** brže od starog ledger `51.94 ms/commit`), stvarni `docker kill -s KILL` + `/data` zamena kontejnera i tamper detekcija (`GET /audit/verify` → `valid: False`); sitna opaska: `store.py` (883L) i `static/index.html` (593L) mogu u sitnije module.
- [x] **Pred-takmičarski sistematski audit & 7 zakrpa pred objavu zadatka (`pre-kickoff-audit.test.mjs`, **`83/83` testova**):**
  - Graceful `SIGTERM` → 5 s → `SIGKILL` timeout + `DEFAULT_OFFICIAL_TIMEOUT_SEC = 300` + `String(claimed_stage)` u [`docker-offline-gate.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/docker-offline-gate.mjs); per-run `POST /admin/usage-log` u [`llm-proxy.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/llm-proxy.mjs); ispravljen kickoff prompt bez `./task-specs/`, dinamički `--trust-dir` do `--max-stages` i čekanje da 4 seat-a budu `Connected` u [`launch-factory-run.sh`](file:///home/gru/Projects/Dark-Factory/scripts/launch-factory-run.sh); tehnički plafon `1..8` faza kroz sve module (uz netaknut default `4`); PID-svesni `withStageStateLock` oporavak mrtvog PID-a; fleksibilniji `PORT`/`"health"` u `validateSubmissionHygiene`; `--harness-root`/`--harness-python` u [`judge-verify.sh`](file:///home/gru/Projects/Dark-Factory/scripts/judge-verify.sh) (`5/5` novih testova, **`83/83`** ceo suite).
- [x] **Starfield × BAND v2.2 audit zakrpe za zvanični `exposure` paket ([`starfield-audit.test.mjs`](file:///home/gru/Projects/Dark-Factory/factory/tests/starfield-audit.test.mjs), **`90/90` testova zeleno**):**
  - **Klasifikacija `harness run` infra vs app grešaka:** [`runOfficialHarnessGate`](file:///home/gru/Projects/Dark-Factory/factory/src/docker-offline-gate.mjs), [`dark-factory-mcp.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/dark-factory-mcp.mjs) i [`log-distiller.mjs`](file:///home/gru/Projects/Dark-Factory/factory/src/log-distiller.mjs) čitaju `report.json` (`state`, `checks`) i `startup.log` — nedostupan Docker / kvar runner-a (`state="error"`, prazan `checks`) daje `INFRASTRUCTURE_ERROR` → `RECOVERY` (uz dozvoljen ograničen retry istog para bez `ALREADY_FAILED`), dok stvarni build/health/test padovi ostaju `BUILD_FAILURE`/`HEALTH_FAILURE`/`TEST_FAILURE`.
  - **Fail-closed provera tima & proxy loga ([`launch-factory-run.sh`](file:///home/gru/Projects/Dark-Factory/scripts/launch-factory-run.sh)):** ne šalje kickoff poruku ako sva 4 očekivana naloga nisu pojedinačno `Connected` u `band list`, prisutna u `band room participants`, ako `COORD_ID` nije tačno jedan neprazan ID (sa podrškom za `(id=...)` i `(role=..., id=...)`) ili ako `POST /admin/usage-log` + `GET /health` ne potvrde izolovan `usageLogPath`.
  - **Zaštita soba & stroža sudijska provera:** [`reset-live-room.sh`](file:///home/gru/Projects/Dark-Factory/scripts/reset-live-room.sh) podrazumevano čuva postojeće BAND sobe (zahteva `--delete-all-rooms`) i sužava Docker čišćenje na `df-*` prefikse (`--prune-docker` opciono); [`judge-verify.sh`](file:///home/gru/Projects/Dark-Factory/scripts/judge-verify.sh) dodaje `--strict-committed`, upozorava kad `room.json`/`usage.json` nisu commit-ovani u `result/`, i u Koraku 7 obavezno proverava `summary.json` (`claimed=True` i `!overshoot` za sve faze); [`setup-codex-home.sh`](file:///home/gru/Projects/Dark-Factory/scripts/setup-codex-home.sh) podržava opcioni `--tool-timeout-sec` (default `600`).
  - **Generički mandati za pun chunked spec handoff & `RECOVERY` retry ([`factory/mandates/*.md`](file:///home/gru/Projects/Dark-Factory/factory/mandates/coordinator.md)):** ažurirani za numerisano slanje dugih faza (`<= 4,000` znakova po poruci), paginirani `dfmcp_read_spec` (`next_offset` dok `has_more=false`) uključujući `Verifier`-a, rešavanje odsutnog seat-a u sobi, i ograničeni retry izuzetak pri `RECOVERY`; [`mandates-lint.test.mjs`](file:///home/gru/Projects/Dark-Factory/factory/tests/mandates-lint.test.mjs) potvrđuje `0` prekršaja kroz **oba** paketa (`tlv-buildathon-2026` i `starfield-buildathon-2026` uključujući `exposure`). *(Istorijski anotirani tag `mandates-frozen-pre-reveal` na `80c89df` ostavljen netaknut.)*
- [x] **Zamrzavanje inicijalnih mandata git tagom `mandates-frozen-pre-reveal` (`80c89df`):** anotirani tag netaknut iz faze pre objave zadatka.

---

### FAZA III — Otkrivanje Zadatka, Pre-Kickoff Provere i `harness` Diff (`0–4 CU` iz rezerve)

#### Dan 7–8 — Subota–Nedelja, 12.–13. decembar: Analiza Zadatka, `starfield-buildathon-2026` Diff i Post-Reveal Lint
- [x] Preuzet zvanični paket [`arena/starfield-buildathon-2026`](file:///home/gru/Projects/Dark-Factory/arena/starfield-buildathon-2026) (`d21d7bc`, track `exposure`, `.venv` Python `3.12.16` sa `requirements.txt`, `54/54` SHA-256 u `kickoff-manifest.json` potvrđeno; spec veličine: Stage 1 `14,284 B`, Stage 2 `10,527 B`, Stage 3 `5,327 B`, Stage 4 `5,566 B` — **bez unošenja `exposure` pojmova u mandate**).
- [x] **[RT-08]** `diff` zvaničnog `harness/` naspram `arena/tlv-buildathon-2026/harness/`: izmenjeno **5 od 17** fajlova (`check.py` `_other_track` detekcija tuđeg track-a, `cli.py` `SUITE_TIMEOUT=3600` i `dd.stop(runner)` na timeout u `isolated` režimu, `control.py` dodat `"exposure"` u `KILLED` `SIGKILL` listu, `docker_driver.py` dodat `host_cpus()`, `usage.py` dodate cene za `claude-haiku-5-5`, `gpt-6-sol`, `gpt-6.2-sol`, `gpt-6.2-astra`). Napomena za `exposure` bodovanje: faze 3 i 4 nose 70% Exposure komponente i zahtevaju lokalno poređenje dnevnog plana naspram početne strategije simulatorom organizatora (`participant-guide.md`).
- [x] **[RT-11]** *Post-reveal lint* i Starfield *preflight* (`launch-factory-run.sh --preset 3-frontier --track exposure --harness-root "$H" --harness-python "$H/.venv/bin/python" --dry-run`): potvrđeno `OK — exposure, official, 4/4 SHA-256, mandati` (`check._mandates(..., "exposure") = []`).
- [x] `docker pull` baznih Python slika (`python:3.12-alpine`, `python:3.12-slim` uz postojeće `node:22-alpine`/`node:22-bookworm-slim` i `df-harness-runner`); ostaje čista živa `exposure` proba u novoj BAND sobi i provera snimanja BAND Desktop prozora pred Run #1.

---

### FAZA IV — Zvanični Build Window: 3 Glavna + 1 Rezervni 3-Frontier Run (Colab `~265.6 CU` kao rezerva)

#### Dan 9 — Ponedeljak, 14. decembar (od 18:00 CET): Kick-off i Zvanični Run #1
- [ ] Kick-off stream: provera da li je organizator ažurirao `starfield-buildathon-2026`, unos BAND Pro promo koda, usklađivanje težina bodovanja (stages / app quality / collaboration)
- [ ] Pre-Run Checklist: `scripts/ensure-services.sh` (proxy, BAND Desktop, Docker), zaključan `upstreams.json` (sa tačnim deklarisanim `Model:` ID-evima), čista pokretačka komanda sa obaveznim Starfield parametrima (`H="/home/gru/Projects/Dark-Factory/arena/starfield-buildathon-2026"`; **bez `--spec-dir` i bez `toy` `--scaffold-dir`**):
  `scripts/launch-factory-run.sh --preset 3-frontier --track exposure --harness-root "$H" --harness-python "$H/.venv/bin/python" --prepare-only --run-id official-run-1`
  + nova prazna BAND soba, čist `runs/official-run-1/result/` repo + prazan `MEMORY.md`, `systemd-inhibit` + `scripts/record-run.sh` (`h264_vaapi`)
- [ ] Pokretanje i završetak Zvaničnog Run-a #1 (`0` intervencija) + čuvanje `metrics.json`, `usage.json`, `room.json` i `cu-ledger.md`

#### Dan 10–11 — Utorak–Sreda, 15.–16. decembar: Forenzika i Zvanični Run #2
- [ ] Analiza padova iz Run-a #1 i isključivo **generička** unapređenja fabrike uz obavezni `harness check --track exposure`
- [ ] Čist Zvanični Run #2 od nule (`scripts/launch-factory-run.sh --preset 3-frontier --track exposure --harness-root "$H" --harness-python "$H/.venv/bin/python" --prepare-only --run-id official-run-2`, nova soba, prazan `MEMORY.md`, `systemd-inhibit`, snimanje)

#### Dan 12–13 — Četvrtak–Petak, 17.–18. decembar: Optimizacija Brzine, Run #3 i Rezervni Slot
- [ ] Fino podešavanje paralelizma i parametara za `exposure` (dnevni plan naspram početne strategije, `restart`/persistencija i poređenje kroz simulator organizatora)
- [ ] Čist Zvanični Run #3 (i po potrebi Run #4 iz rezervnog slota) + izbor jednog najboljeg kompletnog run-a (njegov repo sa neizmenjenom git istorijom + njegov `room.json` + njegov video)

---

### FAZA V — Verifikacija iz Čistog Klona, Video, PDF i Predaja (`0 CU`)

#### Dan 14 — Subota, 19. decembar: `FACTORY.md` i „Judge Simulation“ nad Čistim Klonom
- [ ] Pisanje `README.md`, `FACTORY.md` (arhitektura, tabela `metrics.json` Run #1 vs #2 vs #3, troškovi iz `llm-usage.jsonl` + `usage.json`, poreklo modula iz `Agent 2.0` i `Palimpsest`, dokazani primeri klauzula → auditorov test → uhvaćeni bag → zelen commit)
- [ ] Jednokomandna **Judge Simulation** provera nad čistim klonom (`H="/home/gru/Projects/Dark-Factory/arena/starfield-buildathon-2026"; scripts/judge-verify.sh --run-root runs/official-run-N --room-json <path> --track exposure --harness-root "$H" --harness-python "$H/.venv/bin/python" --strict-committed`):
  - `harness check --track exposure` → `0 problem(s)` i `usage.review()` bez `disallowed` zastavica
  - `docker build --network=none --no-cache` za svaki `stage-N/Dockerfile`
  - `harness run --track exposure --all --mode isolated` + provera `summary.json` (`claimed=true`, `0` overshoot) + ručni UI/API test prema `stage-N/RUN.md` (i provera da `manifest.md` nije u predajnom repou, a `room.json`/`usage.json` jesu)

#### Dan 15 — Nedelja, 20. decembar: Demo Video i PDF Prezentacija
- [ ] Montaža `demo.mp4` (≤ 5 min, < 300 MB) sa obaveznim snimkom BAND Desktop sobe u radu + demonstracijom izolovanog servisa i uhvaćenog baga
- [ ] Izrada kratke PDF prezentacije (8–10 slajdova, < 50 MB)

#### Dan 16 — Ponedeljak, 21. decembar (do 12:00 CET — 6h pre roka u 18:00 CET)
- [ ] Finalna kontrola svih diskvalifikatora i upload predaje na Starfield Labs portalu najkasnije do podneva
