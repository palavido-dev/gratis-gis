<#import "template.ftl" as layout>
<#-- "Check your email" while a provider sign-in is being connected to an
     account that already exists. The parent theme runs the instructions into
     one block with two "Click here" links; here it is one sentence and two
     buttons that say what they do. -->
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("emailLinkIdpTitle", idpDisplayName)}
    <#elseif section = "form">
        <div id="kc-info-message">
            <p id="instruction1" class="instruction">
                ${msg("emailLinkIdp1", idpDisplayName, brokerContext.username, realm.displayName)}
            </p>
            <a id="emailLinkContinue" class="portal-next" href="${url.loginAction}">${msg("emailLinkIdpContinue")}</a>
            <a id="emailLinkResend" class="portal-next portal-quiet" href="${url.loginAction}">${msg("emailLinkIdpResend")}</a>
        </div>
    </#if>
</@layout.registrationLayout>
