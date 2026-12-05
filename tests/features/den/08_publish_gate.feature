# Cross-cutting guardrail. Repos: COPUR/den-engagement-analytics (GET /v1/channels, POST /v1/channels/{platform}/switch),
#   COPUR/daily-ev-news-agent (xApproval/, /api/newsletter/.../approval)
# Kaneo: DEN-62
# Steps v1.1 (STEP-CHANGES-v1.1.md)
@mvp @den @DEN-GATE @UC-NEWS-22 @UC-NEWS-14 @UC-NEWS-16
Feature: Human publish gate and dry-run by default on every channel
  As the account owner (Ali)
  I want every channel to stay in dry-run until I enable it
  So that nothing is published on my accounts without my decision

  Background:
    Given the "DEN" acceptance stack is running

  @p0 @regression @smoke @mvp-v0.1
  Scenario Outline: Channels start in dry-run
    # API: GET /v1/channels
    When the channels are listed
    Then channel "<platform>" is in mode "dry-run"

    Examples:
      | platform  |
      | x         |
      | youtube   |
      | tiktok    |
      | instagram |

  @p0 @regression @mvp-v0.2
  Scenario: Switching a channel live requires the owner role
    # API: POST /v1/channels/{platform}/switch
    When an agent without the owner role switches channel "youtube" to "live"
    Then the request is forbidden
    And channel "youtube" is in mode "dry-run"
