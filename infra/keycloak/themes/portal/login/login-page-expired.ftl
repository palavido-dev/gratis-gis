<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("pageExpiredTitle")}
    <#elseif section = "form">
        <div id="kc-error-message">
            <p id="instruction1" class="instruction">${msg("pageExpiredMsg")}</p>
            <a id="loginRestartLink" class="portal-next" href="${url.loginRestartFlowUrl}">${msg("doTryAgain")}</a>
        </div>
    </#if>
</@layout.registrationLayout>
