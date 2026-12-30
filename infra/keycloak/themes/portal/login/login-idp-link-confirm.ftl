<#import "template.ftl" as layout>
<#import "buttons.ftl" as buttons>
<#-- "You already have an account": the one next step (connect this sign-in to
     the account that is already here) comes first and is the filled button;
     the other way out sits under it as the quiet one. The parent theme lists
     them the other way round. -->
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("confirmLinkIdpTitle")}
    <#elseif section = "form">
        <form id="kc-register-form" class="${properties.kcFormClass!}" action="${url.loginAction}" method="post">
            <@buttons.actionGroup>
                <@buttons.button name="submitAction" id="linkAccount" value="linkAccount" label="confirmLinkIdpContinue"/>
                <#if !hideReviewButton?has_content>
                    <@buttons.button name="submitAction" id="updateProfile" value="updateProfile" label="confirmLinkIdpReviewProfile" type="secondary"/>
                </#if>
            </@buttons.actionGroup>
        </form>
    </#if>
</@layout.registrationLayout>
