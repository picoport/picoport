# Picoport · Fiabilité et capacité d’un tunnel

## Objectif et périmètre

Mesurer combien de lecteurs simultanés peuvent maintenir quatre flux vidéo chacun sans empêcher le chargement de la page. Distinguer capacité de transport, débit de l’accès montant et qualité de lecture. Le point de départ est le client avec expiration après 120 secondes sans crédit. Il utilise un canal WebSocket, limité à 32 échanges.

Les essais de charge utilisent exclusivement une origine jetable et un relais local workerd. Le lien partagé, les accès Cloudflare et le DNS restent inchangés. Aucun changement de stockage ni de cache. Une publication ultérieure devra être validée sur une session de recette, puis déployée en coordonnant les reconnexions.

## P0 · Continuité de service

- [x] Traiter les signaux d’annulation reçus, y compris avant les en-têtes et pendant l’attente. Enlever chaque écouteur et restituer la place une seule fois.
- [x] Détecter côté relais les fenêtres pleines qui ne se vident plus depuis 120 secondes. Préserver les flux qui avancent, les WebSockets et les origines silencieuses.
- [x] Réserver de la capacité au chargement de la page. Mettre les lectures en attente brièvement avec une borne en temps et en nombre. Répondre 503 avec Retry-After si la borne est dépassée. Ne jamais rejouer une écriture.
- [x] Exposer au seul propriétaire des compteurs agrégés, sans adresse IP, secret, chemin ni en-tête.
- [x] Vérifier abandon, expiration, file pleine, nettoyage à l’arrêt et conservation des autres requêtes.

## P1 · Concurrence et équité

- [x] Garder un canal par défaut. Négocier de 1 à 8 canaux avec un jeton de rattachement éphémère, un propriétaire, une URL et une seule durée de vie.
- [x] Répartir les échanges sur les canaux disponibles. Isoler la perte d’un canal secondaire, fermer l’ensemble à la perte du primaire. Tester les anciens clients.
- [x] Adapter le crédit initial à la charge et au nombre de canaux. Borner la mémoire et favoriser les visiteurs qui occupent le moins de places sans pénaliser une adresse partagée par un plafond fixe.
- [x] Tester routage, accès refusé, reprise, arrêt et compatibilité des deux commandes Rust.
- [x] Documenter les options, le budget mémoire, les compromis et la marche arrière.

## Mesure et critères

- [x] Créer un banc reproductible qui ne peut viser que la boucle locale, avec quatre flux HTTP 206 par spectateur, environ 15,5 Mbit/s au total, des requêtes courtes et un contrôle de récupération.
- [x] Mesurer la référence à un canal puis la nouvelle version à 32, 64, 128 et 256 échanges, en augmentant progressivement la charge et en incluant un point de saturation.
- [x] Refaire les points proches de la limite et comparer les résultats à une lecture de véritables vidéos dans des navigateurs isolés. Contrôler les erreurs, les délais de démarrage, le manque de données en lecture, les lectures simultanées et la libération des places.
- [x] Rapporter les conditions, les mesures et la première limite observée, sans extrapoler une garantie de disponibilité Internet.

Un palier passe si chaque flux livre les données prévues à temps avec un premier octet avant 2 s et une seconde de préchargement, si les requêtes courtes passent en 1 s maximum et si le relais récupère en 2 s maximum. Le test doit aussi établir que l’on peut encore demander une page après saturation. Les résultats décrivent ce matériel et ce profil de charge.

[Résultats et protocole reproductible](load-testing.md) · [Données des essais](load-results.csv)

La validation sur un environnement Cloudflare distant reste distincte des essais locaux. En particulier, il faut vérifier le signal de départ du lecteur avant la réception des en-têtes. Le proxy de développement ne l’a pas toujours transmis. Le délai de 30 secondes reste actif dans ce cas.
