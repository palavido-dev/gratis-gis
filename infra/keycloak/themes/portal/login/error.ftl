<#import "template.ftl" as layout>
<#-- One plain page for every refusal: a short title, one sentence, one next
     step. A turned-off account gets its own title; anything else says
     "Something went wrong" instead of "We are sorry...". -->
<@layout.registrationLayout displayMessage=false; section>
    <#if section = "header">
        <#if message?? && message.summary == msg("accountDisabledMessage")>
            ${kcSanitize(msg("accountDisabledTitle"))?no_esc}
        <#else>
            ${kcSanitize(msg("errorTitle"))?no_esc}
        </#if>
    <#elseif section = "form">
        <div id="kc-error-message">
            <p class="instruction">${kcSanitize(message.summary)?no_esc}</p>
            <#if skipLink??>
            <#else>
                <#if client?? && client.baseUrl?has_content>
                    <a id="backToApplication" class="portal-next" href="${client.baseUrl}">${msg("backToApplication")}</a>
                <#elseif url?? && url.loginRestartFlowUrl?has_content>
                    <a id="backToSignIn" class="portal-next" href="${url.loginRestartFlowUrl}">${msg("backToSignIn")}</a>
                </#if>
            </#if>
            <#if traceId??>
                <p class="instruction portal-trace" id="traceId">${msg("traceIdSupportMessage", traceId)}</p>
            </#if>
        </div>
    </#if>
</@layout.registrationLayout>
