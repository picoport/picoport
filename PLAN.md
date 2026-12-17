# Plan d’implémentation de Picoport

Picoport partage un service local via un binaire Rust et un Worker Cloudflare commun à plusieurs postes. Sur un nouveau relais configuré pour `example.com`, la commande `picoport http 8080 --name player` donne `https://picoport-player.example.com`. Le serveur local continue de fonctionner à la fin du tunnel.

## 0 · Cadrage

- [x] Isoler le dépôt dans `tools/expose`. Conserver ngrok, Pages et les configurations existantes.
- [x] Choisir un canal WebSocket sortant par processus et des Durable Objects pour arbitrer les sessions. Garder les secrets Cloudflare côté serveur.
- [x] Séparer les noms persistants des sessions éphémères et prévoir un environnement de test hors DNS public.

## 1 · Contrat et outillage

- [x] Décrire le protocole versionné, les limites, le contrôle d’accès et la terminaison.
- [x] Créer le projet Cargo, le Worker TypeScript, la configuration Wrangler locale et les fichiers de verrouillage.
- [x] Prévoir le routage local par hôte et l’enregistrement des domaines exacts en production.

## 2 · Relais Cloudflare

- [x] Authentifier les postes par jetons individuels, isoler les propriétaires, réserver un nom ou en générer un.
- [x] Gérer la concurrence, les reconnexions, la durée de vie, les battements de cœur, les arrêts et les collisions.
- [x] Relayer HTTP et les WebSockets applicatifs, interdire le cache, borner les ressources et gérer les erreurs.
- [x] Rendre le contrôle des sessions et la protection visiteur utilisables depuis plusieurs postes.

## 3 · Client Rust

- [x] Créer les commandes http, https, login, logout, whoami, list et stop, avec aide et validation.
- [x] Limiter le routage au port choisi sur 127.0.0.1, vérifier TLS, désactiver les redirections automatiques.
- [x] Transporter les requêtes simultanées, réponses binaires et flux WebSocket, gérer les fermetures.
- [x] Ajouter durée maximale, mot de passe visiteur, inspection sans données sensibles et signaux d’arrêt.

## 4 · Intégration et validation

- [x] Exécuter le Worker dans workerd et le binaire contre des origines locales jetables.
- [x] Vérifier noms fixes et automatiques, plusieurs identités et postes, rejet des collisions, isolement des sessions.
- [x] Vérifier HTTP, requêtes concurrentes, flux binaires, WebSocket, authentification visiteur et redirections.
- [x] Vérifier Ctrl+C, kill brutal, expiration, suspension et arrêt distant. Tester les scénarios d’échec.
- [x] Exécuter les contrôles de format, lint, types, tests, compilation optimisée et déploiement à blanc.
- [x] Vérifier le paquet de production dans Miniflare avec interception des appels Cloudflare, y compris le nettoyage des noms temporaires.

## 5 · Livraison

- [x] Documenter installation, démarrage local, utilisation, exploitation Cloudflare, sécurité et limites.
- [x] Vérifier les exemples, l’absence de secrets suivis et la propreté du dépôt. Commit à chaque jalon.
- [x] Distinguer preuves locales et validation sur le domaine public. Ne publier aucun service ni modifier le DNS dans cette demande de développement.

## Validation locale initiale sous le nom XPO

`make install-dev` puis `make check` ont réussi sur macOS ARM64 avec Rust stable 1.95.0 et Node 22.19.0. Les 39 tests ont été exécutés sans exclusion.

| Vérification | Résultat |
| --- | --- |
| Client Rust | 14 tests unitaires, compilation optimisée, rustfmt et Clippy |
| Worker TypeScript | 8 tests unitaires, vérification des types et Prettier |
| Script d’activation | 4 tests avec appels Cloudflare simulés |
| Intégration du client avec workerd | 12 scénarios, dont HTTPS, WSS, suspension et concurrence entre processus |
| Paquet préparé par Wrangler | 1 scénario avec les hôtes de production simulés et les appels API interceptés |
| Essai manuel du binaire optimisé | `xpo http 8080 --name player`, HTTP 200 puis 404 après `xpo stop player` |

## 6 · Mise en service du relais historique XPO

La mise en service a été demandée après la livraison locale. Voir le [guide Cloudflare](docs/cloudflare.md) pour reproduire les opérations.

- [x] Déployer le relais et tester la lecture de la vidéo sur le domaine public nommé `teaser`.
- [x] Arrêter le tunnel `teaser` sans arrêter son origine et vérifier la réponse 404.
- [x] Configurer le compte et la zone du relais en conservant les hôtes fixes et les utilisateurs.
- [x] Créer et détacher des domaines de test via les profils administrateur locaux. Corriger le traitement des suppressions HTTP 204 et déployer la correction.
- [x] Tester le script d’activation avec des appels simulés et vérifier la requête de création à blanc.
- [x] Obtenir l’autorisation Cloudflare et installer le secret dédié `XPO_DOMAIN_TOKEN` sur le relais.
- [x] Vérifier en production les deux modes, la reprise d’un nom depuis un autre profil et la suppression du domaine temporaire.

Le 17 décembre 2026, deux profils XPO distincts sur le même Mac ont utilisé une origine de test sur `127.0.0.1:8080`. L’adresse aléatoire et l’adresse nommée ont renvoyé en HTTPS le contenu attendu. La première tentative immédiate sur un nom neuf a rencontré une erreur DNS locale. Un second essai avec neuf secondes d’attente avant la première résolution a réussi. Le nom `player` a été repris par le second profil. L’arrêt distant et Ctrl+C ont chacun donné une réponse 404. La liste des domaines Cloudflare a confirmé le retrait du domaine temporaire et `xpo list` était vide.

## 7 · Documentation publique

- [x] Rendre les exemples indépendants du domaine de déploiement et conserver les réglages existants.
- [x] Expliquer l’essai local, l’installation du relais, les droits Cloudflare et le rattachement de plusieurs postes.
- [x] Vérifier les commandes et les liens, puis intégrer les instructions en français et en anglais dans le dépôt.

Installation par Cargo dans un répertoire temporaire, essai du relais local et requête HTTP vérifiés sur macOS. Le tunnel répond 200, puis 404 après Ctrl+C. L’origine répond encore 200. Les deux guides utilisent les mêmes blocs de commandes.

## 8 · Renommage en Picoport

- [x] Renommer le paquet Rust et la commande principale. Préserver la commande historique et les profils installés.
- [x] Préparer le relais Picoport pour les nouvelles installations et conserver la compatibilité des anciens relais, des secrets et du protocole v1.
- [x] Actualiser la bannière, les deux guides, le protocole et la [procédure de migration](docs/migration.md).
- [x] Tester les deux commandes, les deux configurations de relais, la séparation des profils et les exemples locaux. Vérifier la connexion au relais existant sans modifier ses domaines.

La suite `make check` passe les 45 tests de Picoport. Elle couvre 17 tests Rust, 13 tests du Worker et de l’activation, 13 scénarios avec le client et workerd et 2 simulations de déploiement avec Miniflare. Les deux configurations Wrangler ont été vérifiées à blanc.

Une installation Cargo isolée sans configuration privée demande l’URL de contrôle. L’exemple du README renvoie `200 Picoport OK` sur `picoport-demo.localhost`, puis `404` après Ctrl+C. L’origine reste joignable. Sur le relais public existant, les commandes `picoport whoami` et `xpo whoami` retrouvent le même compte. Le renommage ne modifie ni le Worker en ligne ni les enregistrements DNS.

## Suite envisagée

Tableau de bord web, statistiques historiques et distribution signée des binaires sont des évolutions distinctes du CLI et du relais. Les tests de cette livraison doivent pouvoir tourner sans compte Cloudflare.

## Fiabilité vidéo et capacité simultanée

Voir le [plan P0 et P1 et ses critères de validation](docs/streaming-plan.md).
