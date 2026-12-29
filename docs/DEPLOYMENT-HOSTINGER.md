# Deployment über den Hostinger-MCP-Server
Diese Anwendung läuft auf dem Hostinger-VPS `srv1248025.hstgr.cloud` (VM-ID `1248025`) als Docker-Compose-Projekt **`static-website`**.
Deployt wird ab jetzt über den **Hostinger-MCP-Server** (Claude-Code-Plugin `hostinger`), nicht mehr über die Hostinger-Weboberfläche.

**Bei jeder Änderung in diesem Repository gilt diese Reihenfolge:**

1. **Bauen und pushen (Multi-Plattform).** Änderungen committen und auf `main` pushen. Der GitHub-Workflow `.github/workflows/docker-publish.yml` baut das Image `ghcr.io/larswillrich/static-website-hoster` für `linux/amd64` und `linux/arm64` und pusht sie nach GHCR (`:latest` plus Commit-Tag).
2. **Auf den fertigen Build warten.** Erst deployen, wenn der Workflow-Lauf erfolgreich abgeschlossen ist und damit alle Images gepusht sind: `gh run list --workflow docker-publish.yml --limit 1` zeigt den Lauf, `gh run watch <run-id> --exit-status` wartet auf das Ende. Schlägt der Lauf fehl, wird **nicht** deployt.
3. **Deployen.** Über den MCP-Server die Operation `vps_docker_update` mit `virtualMachineId: 1248025` und `projectName: "static-website"` ausführen. Sie zieht die neuen `:latest`-Images und erstellt die Container neu; Daten-Volumes bleiben erhalten.
4. **Prüfen.** Mit `vps_docker_list` bzw. `vps_docker_containers` kontrollieren, dass die Container wieder laufen, bei Problemen `vps_docker_logs` lesen, und die Seite im Browser aufrufen.

## Eigene Adresse für hochgeladene Seiten (`sites.host-my-page.com`)

Im Compose-Projekt `static-website` müssen **beide** Teile stehen:

- unter `environment`: `SITES_HOST=sites.host-my-page.com`. Fehlt die Variable, gibt die App (Weboberfläche und MCP) weiter die alten Adressen `host-my-page.com/sites/<slug>/` aus und meldet im Log `SITES_HOST is not set`.
- unter `labels` der Router `staticwebsite-sites`:

  ```yaml
  - "traefik.http.routers.staticwebsite-sites.rule=Host(`sites.host-my-page.com`)"
  - traefik.http.routers.staticwebsite-sites.tls=true
  - traefik.http.routers.staticwebsite-sites.entrypoints=web,websecure
  - traefik.http.routers.staticwebsite-sites.tls.certresolver=mytlschallenge
  ```

Das frühere Hilfsprojekt `static-website-sites` (nur Traefik-Regeln, die `/sites` davorsetzen) darf daneben **nicht** laufen: Mit gesetztem `SITES_HOST` führt es zu 404.

Die Compose-Datei nur im YAML-Editor von hPanel ändern (Docker Manager → `static-website` → Verwalten). Über die API müssten alle Geheimnisse neu mitgeschickt werden.

Prüfen: `https://sites.host-my-page.com/robots.txt` antwortet mit 200, `https://host-my-page.com/sites/<slug>/` leitet mit 301 um, und `list_websites` nennt Adressen auf `sites.`.
