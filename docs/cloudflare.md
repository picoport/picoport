# Activer le relais Cloudflare

Cette procédure concerne l’administrateur du relais. Les postes utilisent exclusivement leur jeton Picoport. Si vous avez déjà déployé un relais sous l’ancien nom, consultez le [guide de migration](migration.md) avant de le mettre à jour. Le script de développement et les tests n’ont besoin d’aucun accès Cloudflare.

## 1. Choisir les hôtes

L’exemple utilise la zone `example.com`, le Worker `picoport-relay` et le domaine de contrôle `picoport.example.com`. Le support de plusieurs postes repose sur deux classes de Durable Objects SQLite dans [wrangler.jsonc](../worker/wrangler.jsonc). Elles sont créées par la migration `v1` au premier déploiement.

| Mode | Configuration | Effet |
| --- | --- | --- |
| Noms fixés à l’avance | Rattacher chaque adresse au Worker et déclarer les noms dans `PICOPORT_HOSTS` | L’accès DNS depuis le Worker est inutile. Seuls ces noms peuvent être activés lors de leur première réservation. |
| Noms à la demande | Fournir les trois secrets de gestion des domaines | Le relais peut créer les adresses exactes lors de leur première réservation, y compris les noms aléatoires. |

Commencer par le mode fixe pour tester une équipe sur `demo`. Le nom DNS `picoport-*.example.com` ne constitue pas un [joker DNS](https://developers.cloudflare.com/dns/manage-dns-records/reference/wildcard-dns-records/). La configuration utilise des [Custom Domains exacts](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) avec certificat géré par Cloudflare. Vérifier la [limite de domaines par zone](https://developers.cloudflare.com/workers/platform/limits/) avant de généraliser la création automatique. Un nouveau domaine peut prendre du temps à répondre pendant l’activation du certificat.

**Avant le déploiement**, ouvrir [worker/wrangler.jsonc](../worker/wrangler.jsonc). Remplacer la valeur fournie de `vars.PICOPORT_DOMAIN` par votre zone active, sans protocole ni chemin. Choisir un nom de Worker libre et donner la même valeur à `name` et à `vars.PICOPORT_SERVICE`. Garder les liaisons et la migration SQLite. Utiliser du JSON strict dans ce fichier, car le script d’activation le lit avec `JSON.parse`. Sur chaque poste, définir `PICOPORT_SERVER=https://picoport.example.com` en remplaçant le domaine par le vôtre. Préférer un domaine enregistrable distinct pour des personnes extérieures à l’équipe. Lire les [limites de confiance](architecture.md#confiance-et-confidentialité).

## 2. Déployer un Worker dédié

Utiliser un compte autorisé à administrer les Workers et les domaines ciblés. Vérifier dans le tableau de bord que le nom de service choisi et les hôtes envisagés sont disponibles. En cas de conflit, choisir de nouveaux noms. Garder les applications existantes sur leurs routes actuelles.

Depuis la racine du dépôt Picoport, ces commandes vérifient le Worker et simulent le déploiement.

```sh
cd worker
npm ci
npm run check
npm test
npm run dry-run
```

Les commandes suivantes ciblent le compte Cloudflare actif. Utiliser un profil adapté et contrôler le compte affiché avant le déploiement.

```sh
npx wrangler login
npx wrangler whoami
npx wrangler deploy --keep-vars
```

La configuration désactive les URL de prévisualisation et `workers.dev`. Elle ne déclare aucune route partagée avec les autres services. Rattacher le domaine de contrôle `picoport.example.com` depuis **Workers & Pages → picoport-relay → Settings → Domains & Routes → Add → Custom Domain**. Laisser `PICOPORT_LOCAL` absent en production.

## 3. Créer les comptes

Toujours dans `worker/`, dans un terminal privé, générer un jeton par personne.

```sh
npm run --silent token -- alice
```

La commande affiche le jeton personnel sur la sortie d’erreur et un objet JSON avec son empreinte SHA-256 sur la sortie standard. Remettre le jeton à son titulaire par un canal confidentiel. Le JSON contient uniquement le nom et l’empreinte. La personne utilisera le jeton brut avec `picoport login`. Conserver celui-ci dans un gestionnaire de mots de passe.

```sh
npx wrangler secret put PICOPORT_USERS
```

Coller le JSON complet à l’invite. Pour plusieurs comptes, fusionner leurs paires nom/empreinte dans **un seul objet JSON**. Chaque mise à jour remplace toute la valeur. Conserver cette liste dans le gestionnaire de secrets de l’équipe pour éviter de perdre les autres comptes. Les noms de comptes suivent les mêmes règles que les noms de tunnel.

Une rotation modifie l’empreinte en conservant le nom de compte et ses réservations. Pour révoquer un poste, arrêter les sessions concernées, puis remplacer le jeton partagé par les postes de ce compte. La suppression d’un secret local par `picoport logout` ne révoque pas le compte. L’authentification est vérifiée à la connexion et lors des appels de contrôle. Ne jamais réattribuer un identifiant de compte à une personne différente.

## 4. Activer les noms de tunnel

### Mode fixe

Ajouter par exemple `picoport-demo.example.com` au même Worker via **Custom Domain**. Déclarer les noms courts, séparés par des virgules.

```sh
npx wrangler secret put PICOPORT_HOSTS
```

Pour ce premier essai, saisir `demo`. Si le compte doit posséder le nom dès le départ, lui faire lancer la première session avant d’inviter d’autres utilisateurs. Ce paramètre indique les domaines déjà attachés. Il ne définit pas de droits par compte et ne retire pas les réservations déjà créées.

### Mode dynamique

Dans le tableau de bord Cloudflare, ouvrir la vue d’ensemble du domaine. Relever [Account ID et Zone ID](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/). Configurer d’abord le compte et la zone comme [secrets Workers](https://developers.cloudflare.com/workers/configuration/secrets/). Les secrets du relais restent sur Cloudflare. Ne jamais les copier dans un client Picoport, dans Git ou dans les journaux.

```sh
npx wrangler secret put PICOPORT_ACCOUNT_ID
npx wrangler secret put PICOPORT_ZONE_ID
```

Une fois le Worker et le domaine de contrôle configurés, arrêter les tunnels pour l’activation. Le compte utilisé doit disposer du rôle [API Token Provisioning ou Super Administrator](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/) et des droits du tableau ci-dessous.

1. Lancer **une seule fois** [Activer-Picoport.command](../Activer-Picoport.command) sur Mac, ou `npm run enable-domains` depuis `worker/`. Le script utilise Node.js 22.19 ou plus récent et le [CLI Cloudflare](https://developers.cloudflare.com/cf/get-started/). Installer celui-ci avec `npm install --global cf` et vérifier `cf --version` dans le même terminal. Pour vérifier uniquement la commande de création sur des identifiants fictifs, utiliser `npm run enable-domains -- --dry-run`.
2. Dans les cinq minutes, comparer le code d’appareil du terminal et celui de Cloudflare. Dans **Sensitive scopes**, activer **Account API Token Provisioning** avant de cliquer sur **Authorize**. Ce droit [autorise le CLI à créer un jeton de compte](https://developers.cloudflare.com/changelog/post/2026-10-01-account-api-token-provisioning/). Il est désactivé par défaut et n’est pas transmis au relais. Si la connexion réussit mais que la création est refusée avec le code 9109, vérifier ce réglage et le rôle du compte. Relancer le script pour obtenir un nouveau code.
3. Vérifier le message de confirmation dans le terminal. Le script vérifie que le domaine de contrôle pointe vers le bon Worker puis enregistre le jeton comme secret `PICOPORT_DOMAIN_TOKEN`. Il refuse de remplacer un jeton déjà installé et supprime le profil local temporaire à la fin.
4. Effectuer la [recette sur le domaine public](#5-recette-sur-le-domaine-public). Si la création du jeton a réussi et que son installation échoue, vérifier dans Cloudflare les jetons du compte nommés `Picoport domains example.com` et révoquer celui resté inutilisé avant de recommencer.

Si un jeton dédié existe déjà, utiliser `npx wrangler secret put PICOPORT_DOMAIN_TOKEN` à la place du script. Séparer ses droits de ceux des personnes qui lancent les tunnels.

| Ressource | Permissions nécessaires |
| --- | --- |
| Compte propriétaire du Worker | [Workers Editor ou Workers Scripts Write](https://developers.cloudflare.com/api/workers/domains/methods/update/) |
| Zone `example.com` uniquement | [Workers Routes Write](https://developers.cloudflare.com/workers/authorization/workers/#routes-and-custom-domains) pour les rattachements et [DNS Read](https://developers.cloudflare.com/api/dns/records/methods/list/) pour vérifier les conflits |

L’édition des Workers couvre le compte. Le relais n’a besoin ni de modifier directement les enregistrements DNS, ni de créer d’autres jetons. Ne pas lui confier les jetons OAuth de connexion ou de renouvellement d’un poste. Conserver `PICOPORT_USERS` et les éventuels hôtes préconfigurés dans `PICOPORT_HOSTS` lors de l’activation.

### Installer un autre poste

1. Suivre les [instructions d’installation du client Picoport](../README.md#install-the-client) sur chaque poste.
2. Exécuter `export PICOPORT_SERVER=https://picoport.example.com` en remplaçant le domaine par celui du relais. Lancer `picoport login` et saisir le **jeton personnel Picoport** via un gestionnaire de secrets. Une personne peut utiliser son jeton sur plusieurs postes. Un autre utilisateur reçoit un compte et un jeton distincts. Aucune connexion au tableau de bord Cloudflare n’est requise pour le client.
3. Vérifier `picoport whoami` et `picoport list`. Lancer `picoport http 8080` pour une session éphémère, ou `picoport http 8080 --name demo` pour une URL stable. Le service doit écouter sur `127.0.0.1:8080` sur ce poste.
4. Si `demo` est déjà actif pour le même compte, terminer la première session avant de reprendre ce nom. La commande `picoport stop demo` agit à distance. Le serveur HTTP d’origine reste disponible localement.

Le relais vérifie l’absence d’entrée DNS avant la création et refuse le remplacement d’un domaine existant. Les domaines nommés restent attachés après la fermeture pour être réutilisés par leur propriétaire. Pour un nom automatique, le relais programme une alarme qui [vérifie](https://developers.cloudflare.com/api/workers/domains/methods/get/) l’identifiant, l’hôte, la zone, le service et l’environnement avant le [détachement](https://developers.cloudflare.com/api/workers/domains/methods/delete/). Les opérations DNS et le stockage local au Durable Object ne forment pas une transaction unique. Vérifier les domaines orphelins après une panne d’API ou un changement de jeton. L’arrêt du transfert est indépendant du délai de nettoyage DNS.

## 5. Recette sur le domaine public

1. Choisir un service de test sans données privées sur `127.0.0.1:8080`. Sur le premier poste, lancer `picoport login`, puis `picoport http 8080 --name demo --password --ttl 10m`.
2. Depuis un autre réseau, visiter `https://picoport-demo.example.com`. Vérifier le certificat, le refus sans identifiants, puis la réponse attendue après connexion avec le nom `picoport`.
3. Sur un autre poste connecté au même compte, exécuter la même commande de tunnel et vérifier le refus 409. Avec le même compte, exécuter `picoport list`, puis `picoport stop demo`. Vérifier la réponse 404 et l’accès direct au serveur local.
4. Si le mode dynamique est activé, lancer une session sans `--name`, vérifier son URL et son détachement après fermeture.
5. Contrôler les règles de cache et de sécurité de la zone. Exclure les hôtes Picoport de toute règle qui forcerait le cache. Vérifier les [quotas Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/).

Pour retirer le relais, arrêter les sessions, révoquer le jeton de gestion dédié et détacher uniquement les hôtes Picoport identifiés. Préserver les données de réservation tant que des liens nommés pourraient être réutilisés. Un redéploiement du Worker peut interrompre les connexions en cours.
