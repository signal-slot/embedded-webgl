#include "platform/native/environment.h"

#include <algorithm>
#include <cstdlib>
#include <thread>

namespace ewgl {

namespace {

// "ja_JP.UTF-8@modifier" -> "ja-JP"; empty for "C", "POSIX" and what is no locale name.
std::string languageTag(std::string locale)
{
    locale = locale.substr(0, locale.find_first_of(".@"));
    if (locale.empty() || locale == "C" || locale == "POSIX")
        return {};
    const size_t underscore = locale.find('_');
    const std::string language = locale.substr(0, underscore);
    const bool letters = std::all_of(language.begin(), language.end(), [](char c) { return c >= 'a' && c <= 'z'; });
    if (!letters || language.size() < 2 || language.size() > 3)
        return {};
    if (underscore == std::string::npos)
        return language;
    const std::string region = locale.substr(underscore + 1);
    const bool valid = !region.empty() && std::all_of(region.begin(), region.end(), [](char c) { return (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'); });
    return valid ? language + "-" + region : language;
}

} // namespace

void nativeSystemEnvironment(Environment &environment)
{
    // navigator.languages, most preferred first: "ja-JP", "ja", "en-US".
    std::vector<std::string> languages;
    const auto add = [&languages](const std::string &tag) {
        if (!tag.empty() && std::find(languages.begin(), languages.end(), tag) == languages.end())
            languages.push_back(tag);
    };
    const auto addLocale = [&add](const std::string &locale) {
        const std::string tag = languageTag(locale);
        add(tag);
        // A browser lists the plain language after the one with a region.
        if (const size_t dash = tag.find('-'); dash != std::string::npos)
            add(tag.substr(0, dash));
    };
    const auto variable = [](const char *name) {
        const char *value = std::getenv(name);
        return std::string(value ? value : "");
    };
    // LANGUAGE is a list, and only counts when a locale other than C is set.
    std::string locale;
    for (const char *name : {"LC_ALL", "LC_MESSAGES", "LANG"}) {
        locale = variable(name);
        if (!locale.empty())
            break;
    }
    if (!languageTag(locale).empty()) {
        const std::string list = variable("LANGUAGE");
        for (size_t start = 0; start <= list.size() && !list.empty();) {
            const size_t end = std::min(list.find(':', start), list.size());
            addLocale(list.substr(start, end - start));
            start = end + 1;
        }
        addLocale(locale);
    }
    if (!languages.empty())
        environment.languages = std::move(languages);
    environment.hardwareConcurrency = int(std::max(1u, std::thread::hardware_concurrency()));
}

} // namespace ewgl
