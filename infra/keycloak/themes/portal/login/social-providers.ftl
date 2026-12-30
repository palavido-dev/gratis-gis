<#--
  "Sign in with ..." buttons under the password form. Replaces the parent
  theme's list so the buttons are ours: one full-width button per provider,
  stacked, and never wider than the card.

  The look follows the provider's TYPE, not the name an admin typed. The
  portal stamps each sign-in method it creates with a kcTheme-kind setting
  (microsoft or google, worked out from the provider's own sign-in address);
  Keycloak hands that to this template as themeConfig. A built-in Microsoft
  or Google method added straight in Keycloak is recognised by its provider
  id. Anything else, including an OpenID Connect or SAML method with any
  name, gets the plain button with its name written out.

  Everything is drawn here (inline SVG): no logo is loaded from another
  address, so the page works behind a firewall and leaks nothing.
-->
<#macro show social>
  <div class="gg-or" role="separator"><span>${msg("orLabel")}</span></div>
  <#-- Kind of every method first, so two of the same kind (two Microsoft
       tenants, say) can be told apart by the name the admin gave each. -->
  <#assign kinds = []>
  <#list social.providers as q>
    <#assign k = (q.themeConfig.kind)!"">
    <#if k != "microsoft" && k != "google">
      <#if (q.providerId)! == "microsoft"><#assign k = "microsoft"><#elseif (q.providerId)! == "google"><#assign k = "google"><#else><#assign k = ""></#if>
    </#if>
    <#assign kinds = kinds + [k]>
  </#list>
  <div id="kc-social-providers" class="gg-idp">
    <ul class="gg-idp-list">
      <#list social.providers as p>
        <#assign kind = (p.themeConfig.kind)!"">
        <#if kind != "microsoft" && kind != "google">
          <#if (p.providerId)! == "microsoft"><#assign kind = "microsoft"><#elseif (p.providerId)! == "google"><#assign kind = "google"><#else><#assign kind = ""></#if>
        </#if>
        <#if kind == "microsoft">
          <#assign label = msg("signInWithProvider", "Microsoft")>
        <#elseif kind == "google">
          <#assign label = msg("signInWithProvider", "Google")>
        <#else>
          <#assign label = msg("signInWithProvider", p.displayName!p.alias)>
        </#if>
        <#assign twin = kind?has_content && (kinds?filter(x -> x == kind)?size gt 1)>
        <li>
          <a id="social-${p.alias}" class="gg-idp-button gg-idp-${kind?has_content?then(kind, "generic")}"
             data-once-link data-disabled-class="gg-idp-busy" href="${p.loginUrl}" aria-label="${label}<#if twin> (${p.displayName!p.alias})</#if>">
            <#if kind == "microsoft">
              <svg class="gg-idp-logo" viewBox="0 0 21 21" width="21" height="21" aria-hidden="true" focusable="false">
                <rect x="1" y="1" width="9" height="9" fill="#f25022"/>
                <rect x="11" y="1" width="9" height="9" fill="#7fba00"/>
                <rect x="1" y="11" width="9" height="9" fill="#00a4ef"/>
                <rect x="11" y="11" width="9" height="9" fill="#ffb900"/>
              </svg>
            <#elseif kind == "google">
              <svg class="gg-idp-logo" viewBox="0 0 48 48" width="18" height="18" aria-hidden="true" focusable="false">
                <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
                <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
                <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
                <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
              </svg>
            <#else>
              <svg class="gg-idp-logo" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
                <path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M15 3h3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-3M10 17l5-5-5-5M15 12H4"/>
              </svg>
            </#if>
            <span class="gg-idp-name">${label}<#if twin><span class="gg-idp-sub">${p.displayName!p.alias}</span></#if></span>
          </a>
        </li>
      </#list>
    </ul>
  </div>
</#macro>
