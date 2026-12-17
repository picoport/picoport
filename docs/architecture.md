# Fonctionnement et limites de Picoport

Le client est un processus Rust par tunnel. Il peut être lancé sur différents postes sans agent permanent, sans port réseau entrant et sans configuration Cloudflare locale. L’adresse de destination est fixée par la commande au lancement.

```text
Visiteur → https://picoport-demo.example.com/...
                  │
           Worker de routage
                  │
          Tunnel « demo » ←── 1 à 8 canaux ── picoport http 8080 --name demo
                  │                                          │
        Directory du compte                        http://127.0.0.1:8080
```

## Création et réservation

1. Le client ouvre une connexion WebSocket authentifiée vers `wss://picoport.example.com/v1/connect`. Le Worker vérifie le jeton personnel et détermine le compte. Le contrôle utilise un hôte distinct du trafic des visiteurs. Sur un domaine de tunnel, même `/v1/me` est une route de l’application.
2. Un Durable Object `Tunnel` par nom arbitre les demandes concurrentes. Le premier compte à réserver un nom en garde la propriété dans le stockage SQLite. Un autre compte reçoit 403. Un deuxième processus du titulaire reçoit 409 tant que le premier est actif.
3. En mode dynamique, le relais rattache l’hôte exact au Worker lors de la première réservation. Une session sans nom utilise 128 bits aléatoires. Son nom reste marqué comme utilisé après l’arrêt pour empêcher une reprise du lien.
4. Le relais génère un identifiant de session unique, ouvre le canal et l’inscrit dans le Durable Object `Directory` du compte. L’index est vérifié lors de chaque liste ou arrêt groupé. Les suppressions comparent les identifiants pour protéger une session plus récente.
5. Le client imprime l’URL quand le relais confirme la session. Cette confirmation n’atteste ni la propagation DNS, ni la validité du certificat public, ni la santé de l’application. Un service arrêté peut redémarrer sur le même port pendant le tunnel.

## Requêtes et flux

Le [protocole v1](../protocol/README.md) transporte des trames de contrôle JSON et des données binaires identifiées. Chaque échange est indépendant. Le client reconstruit les requêtes vers une seule adresse IPv4 de boucle locale. Il remplace `Host`, évite les proxys système et ne suit pas les redirections de l’origine.

Le relais supprime les en-têtes de transport et les valeurs de routage fournies par le visiteur. Il établit `X-Forwarded-Host` et `X-Forwarded-Proto` à partir de la session. Les chemins et paramètres sont transmis sans préfixe. L’application doit savoir produire ses liens publics si elle génère des URL absolues. Les applications qui contrôlent `Origin` ou l’URL de leur WebSocket peuvent nécessiter une configuration propre.

| Ressource | Limite de cette version |
| --- | --- |
| Échanges simultanés par tunnel | 32 par canal, de 1 à 8 canaux, y compris les WebSockets applicatifs |
| Corps d’une requête HTTP | 8 Mio, assemblé côté client avant l’appel local |
| Réponse HTTP | Blocs de 64 Kio maximum. Avec le contrôle de débit négocié, chaque réponse dispose de sa propre fenêtre de 64 Kio à 1 Mio |
| Réponse bloquée | Le client libère l’échange après 120 s consécutives sans autorisation de transmettre alors que des données sont prêtes |
| Message WebSocket applicatif | 1 Mio, texte ou binaire |
| Attente des en-têtes | 30 s côté relais, à partir de l’ouverture de l’échange |
| Durée explicite | De 1 seconde à 7 jours |

HTTP et WebSockets sont les protocoles pris en charge. La version actuelle ne propose ni tunnel TCP brut, ni transfert de trailers HTTP, ni reproduction exacte des codes de fermeture des WebSockets applicatifs. Les limites de la plateforme Cloudflare et les règles de la zone restent applicables.

Le délai de 120 s ne limite ni la durée totale de lecture ni l’attente de nouvelles données de l’origine. À chaque reprise du transfert, le compteur repart de zéro. Une longue pause peut nécessiter de relancer la lecture si le navigateur a cessé de recevoir la vidéo.

Une page peut utiliser plusieurs places pour ses images et ses flux vidéo. Quatre places par tunnel restent accessibles aux requêtes qui ne sont ni des lectures par plage ni des lectures identifiées par le navigateur comme audio ou vidéo. Le relais met brièvement en attente les GET et HEAD sans corps. Si la file est pleine ou après 750 ms, il renvoie `503 Tunnel busy` avec `Retry-After: 1`. Une écriture n’est jamais rejouée. Comparer les mêmes requêtes à l’origine et à travers le tunnel pour distinguer cette saturation d’une erreur de l’application.

La commande `picoport stats demo` renvoie des compteurs agrégés accessibles au propriétaire. Les crédits sont répartis par tours entre les adresses actives. Une adresse commune à plusieurs lecteurs partage les mêmes tours. Les adresses restent en mémoire le temps des échanges. Elles ne sont ni transmises à l’origine ni incluses dans les compteurs.

Un groupe de canaux conserve un seul nom, mot de passe, bail et délai d’expiration. Le canal principal contrôle l’arrêt. Une coupure secondaire interrompt ses échanges en cours. Les autres continuent pendant les tentatives de rétablissement du client. Voir le [protocole](../protocol/README.md) et les [mesures de charge](load-testing.md).

## Arrêt et disponibilité

La fermeture normale agit sur la socket de la commande. Le relais termine les échanges en cours et renvoie 404 aux visites suivantes tant que le nom pointe encore sur lui. Les accès directs au service local continuent. L’arrêt ne peut pas annuler une écriture déjà effectuée dans l’application ni effacer une copie téléchargée par un visiteur.

En cas de fermeture forcée, la connexion est coupée par le système. Si le réseau disparaît sans fermeture ou si le poste est suspendu, le protocole utilise un signal toutes les 5 secondes et un bail de 15 secondes vérifié aux deux extrémités. Ce délai est une cible de détection. La latence et la planification peuvent retarder l’erreur visible. Une session expirée ne se reconnecte pas automatiquement. Relancer la commande pour réactiver le nom réservé.

Les domaines automatiques sont détachés de façon asynchrone. Les domaines nommés restent configurés. Le relais envoie `Cache-Control: private, no-store`. Les règles de cache personnalisées ou les service workers de l’application peuvent modifier ce comportement côté visiteur.

## Confiance et confidentialité

- Les utilisateurs Picoport peuvent publier un service sous le domaine choisi. Réserver cette zone à des personnes de confiance. Pour élargir le public, isoler Picoport sur un autre domaine enregistrable. Le relais retire `Domain` des réponses `Set-Cookie`, mais les navigateurs peuvent déjà envoyer les cookies définis sur le domaine parent et du JavaScript peut en créer. Voir les [règles de portée des cookies](https://developer.mozilla.org/fr/docs/Web/HTTP/Guides/Cookies).
- Le jeton personnel autorise les ouvertures et les arrêts au nom du compte. Sous Unix le client vérifie les permissions privées de son fichier. Sous Windows les droits du répertoire utilisateur s’appliquent. Un profil de compte est partagé par les postes qui utilisent le même jeton.
- Le mot de passe visiteur protège une session et doit être fort. Le relais en conserve l’empreinte en mémoire. La commande suivante doit redemander `--password` pour maintenir cette protection. Les liens lisibles sont faciles à découvrir.
- La terminaison TLS est effectuée chez Cloudflare. Le relais traite le contenu et les en-têtes. Limiter les données sensibles exposées, examiner les règles d’accès et de débit de la zone et protéger les traces de la plateforme. L’inspection locale ne journalise ni corps, ni chemins, ni en-têtes.
- Un serveur de développement peut donner accès à son code source ou à des outils d’administration. Utiliser une origine dédiée et contrôler précisément ce qu’elle sert.

## Exploitation et quotas

Les connexions utilisent l’API WebSocket classique de Durable Objects pour gérer simultanément les flux HTTP, les sockets applicatives et le bail. L’objet reste actif pendant la session, y compris au repos. Les battements de cœur, les requêtes et les opérations de stockage comptent dans les [quotas Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/). Vérifier les quotas pour plusieurs tunnels de longue durée. La mise en hibernation optimisée et l’inspection historique restent des évolutions possibles.

La configuration et la recette publique sont décrites dans le [guide Cloudflare](cloudflare.md).
