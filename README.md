# Valence en direct

Les bus Citéa (Valence Romans Mobilités) en direct sur une carte 3D.

- Position GPS des bus (GTFS-RT Vehicle Position) quand ils en envoient ; sinon position estimée d'après l'horaire et les retards annoncés (GTFS-RT Trip Update).
- Clic sur un bus : direction, retard, prochains arrêts, suivi caméra.
- Clic sur un arrêt : prochains passages.
- Stations Libélo (GBFS) : vélos et places libres.
- Essai à une autre heure : `?heure=8:15`.

Données : [transport.data.gouv.fr](https://transport.data.gouv.fr) (GTFS Citéa, Licence ouverte), fond de carte [OpenFreeMap](https://openfreemap.org) © OpenMapTiles, © contributeurs OpenStreetMap. Carte : [MapLibre GL JS](https://maplibre.org).

Mise à jour des horaires : `python -I build_data.py` puis publier.
