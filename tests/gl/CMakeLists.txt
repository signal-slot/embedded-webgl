cmake_minimum_required(VERSION 3.21)
project(gl-lab LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release)
endif()

find_package(Qt6 REQUIRED COMPONENTS Gui OpenGL)

add_executable(gl-lab main.cpp)
target_link_libraries(gl-lab PRIVATE Qt6::Gui Qt6::OpenGL)
