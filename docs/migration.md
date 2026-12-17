# Passer de XPO à Picoport

[Picoport](../README.md) · [English migration guide](#upgrading-from-xpo)

Vous pouvez installer **Picoport** sur un seul poste et garder le relais existant. Les autres postes peuvent continuer à utiliser `xpo`. Le relais détermine l’adresse publique et conserve la propriété des noms.

| Relais de contrôle | URL renvoyée par `picoport http 8080 --name demo` |
| --- | --- |
| `https://xpo.example.com` | `https://xpo-demo.example.com` |
| `https://picoport.example.com` | `https://picoport-demo.example.com` |

## Sur les postes

Suivez [l’installation du client](../README.md#install-the-client). L’option `--bin picoport` installe uniquement la nouvelle commande. Pour installer aussi `xpo` dans le même répertoire, omettez cette option après avoir vérifié que le nom est disponible. Les deux commandes utilisent le même code.

Remplacez l’adresse d’exemple par **votre URL de contrôle actuelle**. Voici comment vérifier le profil enregistré hors des variables de jeton.

```sh
unset PICOPORT_TOKEN XPO_TOKEN
export PICOPORT_SERVER=https://xpo.example.com
picoport whoami
picoport list
```

- Si votre jeton était uniquement dans l’environnement, utilisez `picoport login` pour l’enregistrer ou définissez `PICOPORT_TOKEN` dans votre gestionnaire de secrets.
- Pour chaque réglage `SERVER`, `TOKEN`, `CONFIG_DIR` et `PASSWORD`, le client cherche d’abord la variable `PICOPORT_…` puis, si elle est absente, `XPO_…`. Avant de changer de relais, retirez les deux variables de jeton. Les jetons enregistrés sur disque sont séparés par origine, port compris.
- Sans répertoire explicite, le client réutilise `xpo/credentials.json` sur place si c’est le seul profil. Si les deux existent, `picoport/credentials.json` est prioritaire, même après `logout`.
- Avec `--password`, le visiteur utilise `xpo` sur le relais historique et `picoport` sur le nouveau relais. Le relais mis à jour accepte aussi `xpo` pour les anciens clients. Le mot de passe reste obligatoire.

Une compilation publique nécessite `PICOPORT_SERVER` ou `XPO_SERVER` au lancement, sauf si l’équipe a intégré `PICOPORT_DEFAULT_SERVER` à la compilation.

## Sur le relais existant

Le changement de client suffit pour utiliser Picoport. Si vous souhaitez aussi mettre à jour le code du Worker **en gardant les URL existantes**, procédez ainsi.

1. Avant de remplacer votre ancienne configuration Wrangler, sauvegardez-la dans `worker/wrangler.production.jsonc`, ignoré par Git. Conservez le nom du Worker, les liaisons Durable Objects, leurs migrations ainsi que `XPO_DOMAIN` et `XPO_SERVICE`.
2. Conservez les secrets `XPO_*` sur ce Worker. La présence de `PICOPORT_DOMAIN` sélectionne la nouvelle configuration complète. Mélanger les deux familles rendrait les anciens secrets inaccessibles au relais. Un jeton de domaines déjà installé reste utilisable.
3. Depuis la racine du dépôt, vérifiez le compte et les liaisons du déploiement à blanc.

```sh
cd worker
npm ci
npx wrangler whoami
npx wrangler deploy --config wrangler.production.jsonc --dry-run
```

4. Attendez la fin des tunnels actifs. Depuis `worker/`, lancez le déploiement uniquement si le nom du Worker et les liaisons correspondent à votre installation.

```sh
npx wrangler deploy --config wrangler.production.jsonc --keep-vars
```

Si vous activez les domaines automatiques pour la première fois sur ce relais, `Activer-XPO.command` sélectionne ce fichier privé s’il existe. Le script d’activation accepte aussi son chemin absolu dans `PICOPORT_WRANGLER_CONFIG`.

Pour adopter les adresses `picoport-…`, préparez un [nouveau relais](cloudflare.md) avec un nom de Worker distinct. Testez-le avant de modifier les webhooks et les liens partagés. Les réservations et les comptes de l’ancien relais ne sont pas transférés automatiquement.

## Upgrading from XPO

[Install the client](../README.md#install-the-client) with `--bin picoport`. Omit that flag if you also want the compatibility command `xpo` and its name is available. You can upgrade one machine at a time without redeploying your Worker.

1. Keep the existing control URL in `PICOPORT_SERVER`. A relay at `xpo.example.com` still returns `xpo-demo.example.com` for `--name demo`. Run `picoport whoami` and `picoport list` to check your account.
2. The client checks each `PICOPORT_*` setting before its `XPO_*` equivalent. Unset both `PICOPORT_TOKEN` and `XPO_TOKEN` before switching servers. Saved tokens are scoped to the exact origin. The client reuses `xpo/credentials.json` in place if no Picoport profile exists.
3. With `--password`, use the visitor username `xpo` on an old relay and `picoport` on a new one. Updated relays also accept `xpo` with the correct password.
4. To update the existing Worker, keep its original configuration in the Git-ignored `worker/wrangler.production.jsonc`. Preserve its name, Durable Object bindings, migrations, `XPO_DOMAIN`, `XPO_SERVICE` and all `XPO_*` secrets. Adding `PICOPORT_DOMAIN` switches the entire configuration. Use the dry run above, wait for active tunnels to close, then deploy with the explicit config and `--keep-vars`.
5. For `picoport-…` URLs, [deploy a separate relay](../README.md#deploy-your-own-relay) and verify it before updating webhooks. User accounts and reservations stay on the original Worker.
